import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { basename, dirname, resolve } from 'node:path';
import { parseJson } from './state.mjs';

/** Only a missing file is empty. A bad read must never become a merge base. */
export function readAccountsFile(file) {
  const unreadable = () => new Error(`${basename(file)} 读取失败`);
  let text;
  try { text = readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw unreadable(); }
  const data = parseJson(text.replace(/^\uFEFF/, ''));
  if (!data?.accounts || typeof data.accounts !== 'object' || Array.isArray(data.accounts) ||
      (data.schema !== undefined && data.schema !== 1)) throw unreadable();
  return data.accounts;
}

const pause = ms => new Promise(done => setTimeout(done, ms));

export async function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const staging = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(staging, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    for (let attempt = 0; ; attempt++) {
      try { renameSync(staging, file); return; }
      catch (error) {
        // Windows refuses the swap while another process has the file open.
        if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
        await pause(25);
      }
    }
  } finally {
    rmSync(staging, { force: true });
  }
}

// A named pipe has one owner and disappears with its process, so a killed
// collector can never leave a stale lock behind.
const pipeName = (directory, name) => {
  const id = createHash('sha256').update(`${resolve(directory).toLowerCase()}|${name}`).digest('hex').slice(0, 32);
  return process.platform === 'win32' ? `\\\\.\\pipe\\ai-pool-${id}` : `/tmp/ai-pool-${id}.sock`;
};

function claim(address) {
  return new Promise((done, fail) => {
    const waiting = new Set();
    const server = createServer(socket => {
      waiting.add(socket);
      socket.on('error', () => {}).on('close', () => waiting.delete(socket));
    });
    server.on('error', error => error.code === 'EADDRINUSE' ? done(null) : fail(error));
    server.listen(address, () => done(() => new Promise(closed => {
      server.close(closed);
      for (const socket of waiting) socket.destroy();
    })));
  });
}

function released(address, timeoutMs) {
  return new Promise(done => {
    const socket = connect(address);
    const finish = () => { clearTimeout(timer); socket.destroy(); done(); };
    const timer = setTimeout(finish, timeoutMs);
    socket.on('error', finish).on('close', finish).resume();
  });
}

// Resolves to null when the lock stays busy past the deadline, or when
// `satisfied` reports that the previous owner already did the work.
export async function withLock(directory, name, action, { waitMs = 5000, satisfied = () => false } = {}) {
  const address = pipeName(directory, name);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const release = await claim(address);
    if (release) {
      try { return await action(); } finally { await release(); }
    }
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await released(address, left);
    if (satisfied()) return null;
    await pause(5);
  }
}
