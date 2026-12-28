// window/bin 下的 .cjs 在用到时直接 require 这些 .mjs。链条里任何一个模块加了顶层等待就 require 不了（ERR_REQUIRE_ASYNC_MODULE），
// 调用处多半吞掉错误，功能悄悄失效。每条都另起干净进程：本进程已经 import 过的模块，require 不会再报。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function fresh(t, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cjs-require-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, USERPROFILE: root, HOME: root, LOCALAPPDATA: path.join(root, 'local'), APPDATA: path.join(root, 'roaming'),
    HERDWARDEN_HOME: path.join(root, 'home'), HERDWARDEN_WRITE_GUARD: '1', HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_SOCKET_PATH: path.join(root, 'herdr.sock') };
  delete env.AI_WINDOW_TITLE_CACHE; // 设了它就绕过了读设置模块那一步
  const run = spawnSync(process.execPath, ['--no-warnings', '-e', code], { cwd: ROOT, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  return { root, out: run.stdout };
}

test('.cjs 取用的 .mjs 都能直接 require', (t) => {
  for (const file of ['./window/lib/settings.mjs', './src/agents/index.mjs', './src/channel.mjs']) fresh(t, `require(${JSON.stringify(file)})`);
});

test('不指定缓存目录时，状态栏的名字信号照样发得出、占得到位', (t) => {
  const { root, out } = fresh(t, `
    const cp = require('node:child_process');
    const spawned = [];
    cp.spawn = (file, args) => { spawned.push(args); return { on() {}, unref() {} }; }; // 不真起改名进程
    const signal = require('./window/bin/window-title-signal.cjs');
    signal.signal('claude', 'sid-1', '项目·对账');
    console.log(JSON.stringify({ spawned: spawned.length, file: signal.cacheFile('claude', 'sid-1'),
      claims: [signal.claimSubmit('a'.repeat(64)), signal.claimSubmit('a'.repeat(64))] }));
  `);
  const got = JSON.parse(out);
  assert.equal(got.spawned, 1);
  assert.deepEqual(got.claims, [true, false]);
  assert.equal(path.dirname(got.file), path.join(root, 'home', 'cache', 'ai-window-title'));
  assert.ok(fs.existsSync(got.file));
});
