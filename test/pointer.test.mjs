import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { REPO } from './helpers/packaged.mjs';

const url = (name) => JSON.stringify(pathToFileURL(path.join(REPO, name)).href);
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
function person(t, clients = { kimi: true }) {
  const user = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pointer-'))), install = path.join(user, 'tools', 'manager');
  t.after(() => fs.rmSync(user, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  fs.mkdirSync(install, { recursive: true });
  fs.writeFileSync(path.join(install, 'local.json'), JSON.stringify({ home: path.join(user, 'data') }));
  const local = path.join(user, 'AppData', 'Local'), pointer = path.join(local, 'Herdwarden', 'location.json');
  fs.mkdirSync(path.dirname(pointer), { recursive: true });
  fs.writeFileSync(pointer, JSON.stringify({ install, clients }));
  const node = (args, env = {}) => spawnSync(process.execPath, ['--no-warnings', ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, USERPROFILE: user, LOCALAPPDATA: local, ...env } });
  const run = (code, env) => { const r = node(['--input-type=module', '-e', code], env); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  return { user, install, local, pointer, run };
}

test('只把本地数据目录指到别处：定位、读、写都不碰原来的位置记录，哪怕那个临时目录就在用户目录里', (t) => {
  const m = person(t), before = fs.readFileSync(m.pointer, 'utf8');
  const code = `import * as p from ${url('src/pointer.mjs')}; import { locate } from ${url('scripts/install.mjs')};
const seen = { target: locate().target, home: locate().home, read: p.readPointer() };
p.writePointer(p.POINTER, { install: 'X:/临时', clients: {} }); console.log(JSON.stringify(seen));`;
  for (const local of [path.join(m.local, 'Temp', '隔离'), fs.mkdtempSync(path.join(os.tmpdir(), 'pointer-local-'))]) {
    t.after(() => fs.rmSync(local, { recursive: true, force: true }));
    assert.deepEqual(m.run(code, { LOCALAPPDATA: local }), { target: path.join(local, 'Programs', 'Herdwarden'), home: path.join(local, 'Herdwarden'), read: null });
    assert.equal(json(path.join(local, 'Herdwarden', 'location.json')).install, 'X:/临时');
    assert.equal(fs.readFileSync(m.pointer, 'utf8'), before);
  }
  assert.equal(m.run(`import { locate } from ${url('scripts/install.mjs')}; console.log(JSON.stringify(locate().target))`), m.install);
  m.run(`import * as p from ${url('src/pointer.mjs')}; p.writePointer(p.POINTER, { ...p.readPointer(), clients: { kimi: false } }); console.log(1)`);
  assert.deepEqual(json(m.pointer).clients, { kimi: false });
});

test('用户目录和本地数据目录只指走一个：说清差哪个', (t) => {
  const m = person(t), other = path.join(os.tmpdir(), '别人'), ask = (user, env) => m.run(`import { halfMoved } from ${url('src/pointer.mjs')}; console.log(JSON.stringify(halfMoved(${JSON.stringify(user)})?.missing ?? null))`, env);
  assert.equal(ask(m.user), null);
  assert.equal(ask(other), null); // 都指走了
  assert.equal(ask(m.user, { LOCALAPPDATA: path.join(other, 'x') }), 'USERPROFILE');
  assert.equal(ask(other, { LOCALAPPDATA: path.join(other, 'AppData', 'Local') }), 'LOCALAPPDATA');
});
