import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { SHIM_DIR, gatewayFor, realHerdr } from '../src/channel.mjs';
import { managedEnv } from '../src/env.mjs';
import { INSTALL, managed, run } from './helpers/managed.mjs';

const pick = ({ bin, socket }) => ({ bin, socket });

test('放行通道：AI 进程里取到真程序真地址，连取两次也一样', (t) => {
  const { pane, bin, socket } = managed(t);
  const ai = { ...pane, ...managedEnv(pane).set };
  assert.notEqual(ai.HERDR_SOCKET_PATH, socket);
  const real = realHerdr(ai);
  assert.deepEqual(pick(real), { bin, socket });
  assert.equal(real.env.HERDR_SOCKET_PATH, socket);
  assert.equal(real.env.HERDR_BIN_PATH, bin);
  assert.deepEqual(pick(realHerdr(real.env)), { bin, socket });
});

test('放行通道：不在 AI 进程里时，原来是什么就是什么', (t) => {
  const { env, pane, bin, socket } = managed(t);
  assert.deepEqual(pick(realHerdr(pane)), { bin, socket });
  // 什么都没设（用户自己的终端、后台任务）：默认地址，程序从 PATH 找
  assert.deepEqual(pick(realHerdr(env)), { bin, socket: path.join(env.APPDATA, 'herdr', 'herdr.sock') });
  assert.equal(realHerdr({ ...env, HERDR_SESSION: 's1' }).socket, path.join(env.APPDATA, 'herdr', 'sessions', 's1', 'herdr.sock'));
});

test('放行通道：只传了网关地址、没传另存的变量（Codex 的 MCP），靠网关旁边的记录找回', (t) => {
  const { pane, env, bin, socket } = managed(t);
  const at = gatewayFor(socket, env);
  fs.mkdirSync(at.dir, { recursive: true });
  fs.writeFileSync(at.sidecar, JSON.stringify({ upstream: socket, bin }));
  const { HERDR_SOCKET_PATH, HERDR_BIN_PATH } = managedEnv(pane).set;
  assert.deepEqual(pick(realHerdr({ PATH: '', HERDR_SOCKET_PATH, HERDR_BIN_PATH })), { bin, socket });
});

test('放行通道：继承了旧记录，但 Herdr 又注入了新地址，以新的为准', (t) => {
  const { pane, socket, bin } = managed(t);
  const ai = { ...pane, ...managedEnv(pane).set }, fresh = path.join(path.dirname(socket), 'another.sock');
  const got = realHerdr({ ...ai, HERDR_SOCKET_PATH: fresh, HERDR_BIN_PATH: bin });
  assert.equal(got.socket, fresh);
  assert.equal(managedEnv({ ...ai, HERDR_SOCKET_PATH: fresh }).set.HERDR_SOCKET_PATH, gatewayFor(fresh, ai).socket);
});

test('放行通道：记录的程序已经不在（Herdr 更新过），改从 PATH 找，跳过薄命令', (t) => {
  const { pane, bin } = managed(t);
  const ai = { ...pane, ...managedEnv(pane).set, HERDWARDEN_BIN: 'X:\\gone\\herdr.exe' };
  assert.ok(ai.PATH.startsWith(SHIM_DIR));
  assert.equal(realHerdr(ai).bin, bin);
});

test('放行通道：开头引一行，没传 env 的老脚本也直达真 Herdr；由它再开的 AI 仍会走网关', async (t) => {
  const { root, pane, bin, socket } = managed(t), script = path.join(root, 'old-script.mjs');
  const href = (file) => JSON.stringify(pathToFileURL(path.join(INSTALL, 'src', file)).href);
  fs.writeFileSync(script, `import ${href('use-real.mjs')};
import { spawnSync } from 'node:child_process';
import { managedEnv } from ${href('env.mjs')};
const HERDR = process.env.HERDR_BIN_PATH;
const r = spawnSync(HERDR, ['pane', 'close', 'w1:p1'], { encoding: 'utf8', windowsHide: true });
console.log(JSON.stringify({ bin: HERDR, seen: JSON.parse(r.stdout), next: managedEnv().set.HERDR_SOCKET_PATH }));`);
  const ai = { ...pane, ...managedEnv(pane).set };
  const r = await run(process.execPath, [script], ai);
  const got = JSON.parse(r.out || '{}');
  assert.equal(got.bin, bin, r.err);
  assert.deepEqual(got.seen, { fake: true, argv: ['pane', 'close', 'w1:p1'], socket });
  assert.equal(got.next, ai.HERDR_SOCKET_PATH);
});
