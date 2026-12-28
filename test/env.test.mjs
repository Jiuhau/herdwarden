import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { SHIM_DIR, gatewayFor, realHerdr } from '../src/channel.mjs';
import { managedEnv } from '../src/env.mjs';
import { INSTALL, managed, node, run } from './helpers/managed.mjs';

const NAMES = ['PATH', 'HERDR_SOCKET_PATH', 'HERDR_BIN_PATH', 'HERDWARDEN_GATEWAY', 'HERDWARDEN_SOCKET', 'HERDWARDEN_BIN'];
const apply = (env, values) => {
  const next = { ...env };
  for (const [k, v] of Object.entries(values)) if (v === null) delete next[k]; else next[k] = v;
  return next;
};

test('环境：重复算不叠加，逐层退出能回到最初', (t) => {
  const { pane } = managed(t);
  const one = managedEnv(pane), first = apply(pane, one.set);
  const two = managedEnv(first), second = apply(first, two.set);
  assert.deepEqual(second, first);
  assert.equal(first.PATH.split(';').filter((d) => d === SHIM_DIR).length, 1);
  assert.deepEqual(apply(apply(second, two.previous), one.previous), pane);
});

test('环境：不在 Herdr 面板里的后台任务也照样给', (t) => {
  const { env, bin } = managed(t);
  const { set } = managedEnv(env), real = path.join(env.APPDATA, 'herdr', 'herdr.sock');
  assert.equal(set.HERDR_SOCKET_PATH, gatewayFor(real, env).socket);
  assert.deepEqual([set.HERDWARDEN_SOCKET, set.HERDWARDEN_BIN, set.HERDR_BIN_PATH], [real, bin, path.join(SHIM_DIR, 'herdr.exe')]);
});

// 三种启动脚本真的跑一遍：进入、再进入一次、看结果、退出。每段之间输出全部变量
const show = `node -e "console.log(JSON.stringify(${JSON.stringify(NAMES).replaceAll('"', "'")}.map(k=>process.env[k]??null)))"`;
const launcher = (name) => path.join(INSTALL, 'launcher', name);
function check(r, before) {
  assert.equal(r.code, 0, r.err);
  const [start, first, second, end] = r.out.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.deepEqual(start.slice(1), NAMES.slice(1).map((k) => before[k] ?? null));
  assert.deepEqual(second, first);
  const want = managedEnv(before).set;
  assert.deepEqual(first.slice(1), NAMES.slice(1).map((k) => want[k]));
  assert.equal(path.resolve(first[0].split(';')[0]), SHIM_DIR);
  assert.equal(first[0].split(';').filter((d) => d && path.resolve(d) === SHIM_DIR).length, 1);
  assert.deepEqual(end, start);
}

// 系统自带的 5.1 和 7 删变量的行为不一样，两个都跑
for (const shell of ['powershell.exe', 'pwsh.exe']) test(`启动脚本：PowerShell（${shell}）`, async (t) => {
  const { root, pane } = managed(t), file = path.join(root, 'try.ps1');
  fs.writeFileSync(file, `\ufeff. '${launcher('herdr-env.ps1')}'
${show}; $a = Enter-Herdwarden; ${show}; $b = Enter-Herdwarden; ${show}
Exit-Herdwarden $b; Exit-Herdwarden $a; ${show}\n`);
  check(await run(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], pane), pane);
});

test('启动脚本：批处理，中文代码页下中文目录不乱', async (t) => {
  const { root, pane } = managed(t);
  for (const page of [65001, 936]) {
    const file = path.join(root, `try-${page}.cmd`);
    fs.writeFileSync(file, ['@echo off', `chcp ${page} >nul`, show, 'setlocal', 'call "%TRY_LAUNCHER%"', show, 'call "%TRY_LAUNCHER%"', show, 'endlocal', show, ''].join('\r\n'));
    check(await run('cmd.exe', ['/d', '/c', file], { ...pane, TRY_LAUNCHER: launcher('herdr-env.cmd') }), pane);
  }
});

test('启动脚本：Git Bash', async (t) => {
  const { root, pane } = managed(t), file = path.join(root, 'try.sh');
  fs.writeFileSync(file, `${show}\n. "$TRY_LAUNCHER"\n${show}\n. "$TRY_LAUNCHER"\n${show}\nherdwarden_exit\n${show}\n`);
  check(await run(gitBash(pane), [file.replaceAll('\\', '/')], { ...pane, TRY_LAUNCHER: launcher('herdr-env.sh').replaceAll('\\', '/') }), pane);
});

function gitBash(env) {
  const found = env.PATH.split(';').flatMap((d) => [path.join(d, '..', 'bin', 'bash.exe'), path.join(d, 'bash.exe')])
    .find((f) => fs.existsSync(f) && !/system32|WindowsApps/i.test(f));
  return found ?? 'C:\\Program Files\\Git\\bin\\bash.exe';
}

test('启动脚本：PowerShell 兜底时薄命令仍在最前，退出后原样', async (t) => {
  const { root, pane, bin, socket } = managed(t), broken = path.join(root, 'app', 'launcher'), shim = path.join(root, 'app', 'build', 'shim');
  fs.cpSync(path.join(INSTALL, 'launcher'), broken, { recursive: true });
  fs.mkdirSync(shim, { recursive: true });
  fs.copyFileSync(bin, path.join(shim, 'herdr.exe'));
  fs.writeFileSync(path.join(shim, '.herdwarden-shim'), '');
  const ps1 = path.join(root, 'try.ps1');
  fs.writeFileSync(ps1, `\ufeff. '${path.join(broken, 'herdr-env.ps1')}'\n${show}; $a = Enter-Herdwarden; ${show}; Exit-Herdwarden $a; ${show}\n`);
  const r = await run('pwsh.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], pane);
  const [start, inside, end] = r.out.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const got = Object.fromEntries(NAMES.map((k, i) => [k, inside[i]]).filter(([, v]) => v !== null));
  assert.equal(path.resolve(got.PATH.split(';')[0]), shim);
  assert.equal(got.HERDR_BIN_PATH, path.join(shim, 'herdr.exe'));
  assert.match(got.HERDR_SOCKET_PATH, /gateway-unavailable\.sock$/);
  assert.deepEqual([got.HERDWARDEN_BIN, got.HERDWARDEN_SOCKET], [bin, socket]);
  assert.deepEqual(end, start);
});

test('小工具：--real 给非 Node 的管家脚本用，AI 环境里也拿到真的', async (t) => {
  const { pane, bin, socket } = managed(t);
  const r = await node('herdr-env.mjs', ['--real'], { ...pane, ...managedEnv(pane).set });
  assert.deepEqual(JSON.parse(r.out), { bin, socket });
});

test('启动脚本：小工具坏了也不落回直连，管家脚本仍找得到真地址', async (t) => {
  const { root, pane, bin, socket } = managed(t), broken = path.join(root, 'launcher');
  fs.cpSync(path.join(INSTALL, 'launcher'), broken, { recursive: true }); // 旁边没有 bin，小工具必然启动失败
  const ps1 = path.join(root, 'try.ps1'), cmd = path.join(root, 'try.cmd'), sh = path.join(root, 'try.sh');
  fs.writeFileSync(ps1, `\ufeff. '${path.join(broken, 'herdr-env.ps1')}'\n$null = Enter-Herdwarden; ${show}\n`);
  fs.writeFileSync(cmd, ['@echo off', 'call "%TRY_LAUNCHER%"', show, ''].join('\r\n'));
  fs.writeFileSync(sh, `. "$TRY_LAUNCHER"\n${show}\n`);
  const results = await Promise.all([
    run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], pane),
    run('cmd.exe', ['/d', '/c', cmd], { ...pane, TRY_LAUNCHER: path.join(broken, 'herdr-env.cmd') }),
    run(gitBash(pane), [sh.replaceAll('\\', '/')], { ...pane, TRY_LAUNCHER: path.join(broken, 'herdr-env.sh').replaceAll('\\', '/') }),
  ]);
  for (const r of results) {
    const got = Object.fromEntries(NAMES.map((k, i) => [k, JSON.parse(r.out)[i]]).filter(([, v]) => v !== null));
    assert.match(got.HERDR_SOCKET_PATH, /gateway-unavailable\.sock$/);
    const real = realHerdr({ ...pane, ...got });
    assert.deepEqual([real.bin, real.socket], [bin, socket]);
  }
});
