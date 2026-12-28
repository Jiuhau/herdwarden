import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { managerDir, sharedFile } from '../app/settings.mjs';

test('装好的插件按自己带的记录找管家；记录没有或坏了就用插件所在的仓库', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = path.join(root, 'console-plugin'), note = path.join(plugin, 'manager.json');
  fs.mkdirSync(plugin);
  assert.equal(managerDir({}, plugin), root);
  for (const text of ['{', '{}']) { fs.writeFileSync(note, text); assert.equal(managerDir({}, plugin), root); }
  fs.writeFileSync(note, '\ufeff' + JSON.stringify({ manager: path.join(root, 'manager') }));
  assert.equal(managerDir({}, plugin), path.join(root, 'manager'));
});

test('公共脚本先用管家自带的，管家没有的才去公共目录找', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-file-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agents = path.join(root, 'agents'), manager = path.join(root, 'manager');
  const own = path.join(manager, 'window', 'bin/a.mjs'), other = path.join(agents, 'bin/a.mjs');
  assert.equal(sharedFile(agents, manager, 'bin/a.mjs'), own);
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, '');
  assert.equal(sharedFile(agents, manager, 'bin/a.mjs'), other);
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, '');
  assert.equal(sharedFile(agents, manager, 'bin/a.mjs'), own);
});
