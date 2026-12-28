// 一套独立的管家环境：临时数据目录、假 herdr 程序、假 Herdr 地址。不碰真正的 Herdr。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureShim } from '../../src/build-shim.mjs';
import { INSTALL } from '../../src/channel.mjs';
import { stopGateway } from '../../src/supervisor.mjs';

export { INSTALL };

export function managed(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Herdwarden 测试-'));
  const fakeDir = path.join(root, 'fake bin'), bin = path.join(fakeDir, 'herdr.exe'), socket = path.join(root, 'real', 'herdr.sock');
  fs.mkdirSync(fakeDir);
  fs.copyFileSync(path.join(ensureShim(), 'herdr.exe'), bin);
  fs.writeFileSync(path.join(fakeDir, 'herdr.launch'), `${process.execPath}\r\n${fileURLToPath(new URL('./fake-herdr-cli.mjs', import.meta.url))}\r\n`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HERDR_|HERDWARDEN_(?!WRITE_GUARD$)|PATH$)/i.test(k)));
  // 真 herdr 所在目录全部去掉，找不到假程序就报错，不会误用真的
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter((d) => d && !fs.existsSync(path.join(d, 'herdr.exe')));
  const env = { ...clean, PATH: [fakeDir, ...dirs].join(path.delimiter), APPDATA: path.join(root, 'appdata'), HERDWARDEN_HOME: path.join(root, 'home') };
  t.after(async () => {
    await stopGateway(socket, env).catch(() => {});
    await stopGateway(path.join(env.APPDATA, 'herdr', 'herdr.sock'), env).catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  return { root, bin, socket, env, pane: { ...env, HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: bin, HERDR_ENV: '1' } };
}

export function run(file, args, env, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}
export const node = (script, args, env) => run(process.execPath, [path.join(INSTALL, 'bin', script), ...args], env);
