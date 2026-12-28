// 7 处取 Herdr 程序和地址的地方，在各种环境下取到什么。只记录调用，不启动任何 Herdr。
import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { dropHome, makeHome, writeSettings } from '../test/sandbox.mjs';

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-real '));
after(() => fs.rmSync(box, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const SCRIPTS = 'skills/handoff/scripts/';
const ENTRIES = ['dispatch_window', 'auto_handoff'];
// 「让高优任务先用模拟器」那份脚本归公共脚本目录，装了才查它取哪个程序
const OTHER = path.join(os.homedir(), '.agents', 'mcp/window-dispatch/update-priority.mjs');
const other = fs.existsSync(OTHER) ? fs.readFileSync(OTHER, 'utf8') : null;
const PUBLIC = ['runtimeHerdr', 'herdrCall', 'visibleScreen', 'herdrAction', ...(other ? ['updatePriority'] : [])];
const DEFAULT_BIN = /'([^']+\/herdr\.exe)'/.exec(other ?? '')?.[1];
const install = path.join(box, 'new', 'install');

const PROBE = `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const out = { base: { ...process.env } }; let key;
await import(new URL('../install/src/write-guard.mjs', import.meta.url)); // 总闸先装好，下面这个只记不起的假函数盖在它上面
cp.spawnSync = (bin, args, options = {}) => {
  out[key] ??= { bin: bin ?? null, args, options: { ...options, env: Boolean(options.env) }, env: { ...(options.env ?? process.env) } };
  return { status: 1, stdout: '', stderr: '' };
};
syncBuiltinESMExports();
globalThis.probeEntry = (bin) => { out[key] = { bin: bin ?? null, env: { ...process.env } }; };
const at = async (name, run) => { key = name; try { await run(); } catch (e) { (out.errors ??= {})[name] = String(e?.code ?? e?.message); } };
const load = (f) => import(new URL(f, import.meta.url));
if (process.argv[2]) {
  const name = process.argv[2];
  process.argv = [process.argv[0], 'x', 'find', '--dry-run', '--pane', 'w1:p1', '--file', 'X:/none.md'];
  await at(name, () => load('../install/window/${SCRIPTS}' + name + '.mjs'));
} else {
  const reports = await load('../install/window/hooks/dispatch-reports.mjs'), identity = await load('../install/window/bin/window-identity.mjs');
  const ready = await load('../install/window/bin/dispatch-readiness.mjs');
  await at('runtimeHerdr', () => reports.runtimeHerdr()('pane', 'list'));
  await at('herdrCall', () => identity.herdrCall(process.env, 'pane', 'list'));
  await at('visibleScreen', () => ready.visibleScreen('w1:p1'));
  await at('herdrAction', () => ready.herdrAction()('pane', 'send-keys', 'w1:p1', 'enter'));
  ${other ? "const priority = await load('./mcp/window-dispatch/update-priority.mjs'); await at('updatePriority', () => priority.defaultHerdr('pane', 'read', 'w1:p1'));" : ''}
  out.untouched = JSON.stringify(process.env) === JSON.stringify(out.base);
}
process.stdout.write('\\n@@' + JSON.stringify(out));
`;

/** 造一份副本，露出没导出的函数，独立脚本截到取程序那一行为止。返回副本里的公共目录。 */
function sandbox(name) {
  const home = path.join(box, name), root = makeHome(home), code = path.join(writeSettings(home), 'window');
  after(() => dropHome(home));
  if (other) fs.appendFileSync(path.join(root, 'mcp/window-dispatch/update-priority.mjs'), '\nexport { defaultHerdr };\n');
  for (const n of ENTRIES) {
    const file = path.join(code, SCRIPTS + n + '.mjs'), text = fs.readFileSync(file, 'utf8');
    const cut = /^const HERDR = .*$/m.exec(text);
    assert.ok(cut, n + ' 里找不到取程序那一行，测试要跟着改');
    fs.writeFileSync(file, text.slice(0, cut.index + cut[0].length) + '\nglobalThis.probeEntry(HERDR);\n');
  }
  fs.writeFileSync(path.join(root, 'probe.mjs'), PROBE);
  return root;
}

function runProbe(root, env, arg) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'probe.mjs'), ...(arg ? [arg] : [])], { env, windowsHide: true, timeout: 30000 });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.once('error', reject);
    child.once('close', () => {
      const at = out.lastIndexOf('\n@@');
      if (at < 0) reject(new Error(`${arg ?? '公共函数'} 没跑完：${err}`)); else resolve(JSON.parse(out.slice(at + 3)));
    });
  });
}

/** 7 处各取一次。最多同时 3 个进程。 */
async function probe(root, env) {
  const all = {}, queue = [null, ...ENTRIES];
  await Promise.all([1, 2, 3].map(async () => {
    while (queue.length) {
      const { errors, ...got } = await runProbe(root, env, queue.shift());
      Object.assign(all, got, { errors: { ...all.errors, ...errors } });
    }
  }));
  assert.equal(all.untouched, true, '公共函数改了 process.env');
  return all;
}

const root = sandbox('new'), pointer = path.join(box, 'new', 'AppData', 'Local', 'Herdwarden', 'location.json');

function fakeInstall(name, source) {
  const dir = path.join(box, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'channel.mjs'), source);
  return JSON.stringify({ install: dir });
}
const broken = {
  没装: null,
  位置记录损坏: '{',
  安装目录不在: JSON.stringify({ install: path.join(box, 'gone') }),
  模块损坏: fakeInstall('bad', 'export const realHerdr = ('),
  取值报错: fakeInstall('throwing', "export const realHerdr = () => { throw new Error('x'); };"),
};
const installed = JSON.stringify({ install });
const setState = (text) => (text === null ? fs.rmSync(pointer, { force: true }) : fs.writeFileSync(pointer, text));

const real = path.join(box, 'real', 'herdr.exe'), socket = path.join(box, 'real', 'herdr.sock');
fs.mkdirSync(path.dirname(real));
fs.writeFileSync(real, '');
// 从接了网关的窗口里跑时，PATH 最前面是同名薄命令的目录，也要拿掉，不然不算普通环境
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HERDR_|HERDWARDEN_(?!WRITE_GUARD$)|AGENT_TASK|NODE_TEST_CONTEXT)/i.test(k))
  .filter(([k]) => !/^(?:USERPROFILE|LOCALAPPDATA)$/i.test(k)).concat(Object.entries({ USERPROFILE: path.join(box, 'new'), LOCALAPPDATA: path.join(box, 'new', 'AppData', 'Local') })) // 位置记录按用户目录找，要找到这份副本里的
  .map(([k, v]) => [k, /^path$/i.test(k) ? v.split(path.delimiter).filter((d) => !/[\\/]build[\\/]shim[\\/]?$/i.test(d)).join(path.delimiter) : v]));
const pane = { ...clean, HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: real };
const without = (env, ...names) => Object.fromEntries(Object.entries(env).filter(([k]) => !names.includes(k)));

const plain = {
  面板里: pane,
  程序名不是绝对路径: { ...pane, HERDR_BIN_PATH: 'mock-herdr' },
  程序变量是空的: { ...pane, HERDR_BIN_PATH: '' },
  没有程序变量: without(pane, 'HERDR_BIN_PATH'),
  没有地址变量: without(pane, 'HERDR_SOCKET_PATH'),
  不在面板里: clean,
};

for (const [label, env] of Object.entries(plain)) {
  test(`普通环境（${label}）：装没装管家、坏没坏，都和原来一样`, async () => {
    let first;
    for (const [state, text] of Object.entries({ ...broken, 装了: installed })) {
      setState(text);
      const got = await probe(root, env);
      first ??= got;
      assert.deepEqual(got, first, state);
    }
    const bin = env.HERDR_BIN_PATH, fallback = bin || 'herdr';
    const want = {
      runtimeHerdr: bin ?? null, herdrAction: bin ?? null, herdrCall: fallback, visibleScreen: fallback,
      ...(other ? { updatePriority: bin || (DEFAULT_BIN && fs.existsSync(DEFAULT_BIN) ? DEFAULT_BIN : 'herdr') } : {}),
      dispatch_window: bin ?? null, auto_handoff: fallback,
    };
    for (const [name, expected] of Object.entries(want)) {
      assert.equal(first[name].bin, expected, name);
      assert.deepEqual(first[name].env, name === 'updatePriority' ? { ...first.base, HERDR_BIN_PATH: expected } : first.base, name);
    }
  });
}

/** 接上网关后 AI 进程的环境，和网关旁边的记录。不启动网关。 */
async function gatewayEnvs() {
  const { managedEnv } = await import(pathToFileURL(path.join(install, 'src', 'env.mjs')));
  const { gatewayFor } = await import(pathToFileURL(path.join(install, 'src', 'channel.mjs')));
  const inside = { ...pane, HERDWARDEN_HOME: path.join(box, 'new', 'manager') };
  const ai = { ...without(inside, ...Object.keys(inside).filter((k) => k.toUpperCase() === 'PATH')), ...managedEnv(inside).set };
  assert.notEqual(ai.HERDR_BIN_PATH, real);
  assert.notEqual(ai.HERDR_SOCKET_PATH, socket);
  const at = gatewayFor(socket, ai);
  fs.mkdirSync(at.dir, { recursive: true });
  fs.writeFileSync(at.sidecar, JSON.stringify({ upstream: socket, bin: real }));
  return { 变量都有: ai, 只传了程序和网关地址: without(ai, ...Object.keys(ai).filter((k) => k.startsWith('HERDWARDEN_') && k !== 'HERDWARDEN_WRITE_GUARD')) };
}

test('接上网关：7 处都取到真程序和真地址', async () => {
  for (const [label, env] of Object.entries(await gatewayEnvs())) {
    setState(installed);
    const got = await probe(root, env);
    for (const name of [...PUBLIC, ...ENTRIES]) {
      assert.equal(got[name].bin, real, label + name);
      assert.deepEqual(got[name].env, { ...got.base, HERDR_BIN_PATH: real, HERDR_SOCKET_PATH: socket }, label + name);
    }
  }
});

test('接上网关但管家没了或坏了：不报错，用环境里给的', async () => {
  for (const [label, env] of Object.entries(await gatewayEnvs())) {
    for (const [state, text] of Object.entries(broken)) {
      setState(text);
      const got = await probe(root, env);
      for (const name of [...PUBLIC, ...ENTRIES]) {
        assert.equal(got[name].bin, env.HERDR_BIN_PATH, label + state + name);
        assert.deepEqual(got[name].env, got.base, label + state + name);
      }
    }
  }
});
