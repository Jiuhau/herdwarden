import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { focusWindow, readWindowMap } from '../app/windows.mjs';
import { UserError } from '../app/util.mjs';

function makeFakeHerdr(t, scriptBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-win-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, 'calls.jsonl');
  const script = path.join(root, 'fake-herdr.mjs');
  fs.writeFileSync(script, `
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
${scriptBody}
`, 'utf8');
  return {
    root,
    log,
    herdr: () => ({ bin: process.execPath, prefix: [script], env: process.env }),
    calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [],
  };
}

test('focusWindow 只切 Herdr 标签不调前台置顶，返回 foregrounded: false', async (t) => {
  const fake = makeFakeHerdr(t, `
if (args[0] === 'pane' && args[1] === 'get') {
  console.log(JSON.stringify({ result: { pane: { pane_id: args[2], tab_id: 'w1:t9', workspace_id: 'w1' } } }));
  process.exit(0);
}
if (args[0] === 'tab' && args[1] === 'focus') {
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
process.exit(1);
`);
  const res = await focusWindow({ herdr: fake.herdr, liveWindows: false, windowMap: path.join(fake.root, 'missing.js') }, 'w1:p2');
  assert.deepEqual(res, { ok: true, paneId: 'w1:p2', tabId: 'w1:t9', foregrounded: false });
  assert.deepEqual(fake.calls(), [['pane', 'get', 'w1:p2'], ['tab', 'focus', 'w1:t9']]);
});

test('focusWindow 在 pane get 缺 tab_id 时退回窗口缓存并校验无效参数与失败', async (t) => {
  const fake = makeFakeHerdr(t, `
if (args[0] === 'pane' && args[1] === 'get') {
  console.log(JSON.stringify({ result: { pane: { pane_id: args[2] } } }));
  process.exit(0);
}
if (args[0] === 'tab' && args[1] === 'focus' && args[2] === 'w2:t3') {
  process.exit(0);
}
process.exit(1);
`);
  const mapFile = path.join(fake.root, 'windows.js');
  fs.writeFileSync(mapFile, 'window.paintMap(' + JSON.stringify({ at: 100, items: [{ id: 'w2:p5', tabId: 'w2:t3' }] }) + ');');
  const settings = { herdr: fake.herdr, liveWindows: false, windowMap: mapFile };
  const res = await focusWindow(settings, 'w2:p5');
  assert.deepEqual(res, { ok: true, paneId: 'w2:p5', tabId: 'w2:t3', foregrounded: false });
  assert.deepEqual(fake.calls(), [['pane', 'get', 'w2:p5'], ['tab', 'focus', 'w2:t3']]);

  await assert.rejects(focusWindow(settings, 'bad-pane'), UserError);
  await assert.rejects(focusWindow(settings, 'w2:p99'), /无法跳转/);
});

test('readWindowMap 附带 collab 互发与待投递摘要，读失败时静默给空数组', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'win-map-collab-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mapFile = path.join(root, 'windows.js');
  fs.writeFileSync(mapFile, JSON.stringify({ at: 12345, items: [{ id: 'w1:p1', name: '甲窗' }] }));

  const sample = {
    tells: [{ at: 2000, id: 'a1', summary: '已送达消息', state: 'sent' }],
    pending: [{ at: 3000, id: 'b2', summary: '排队消息', state: 'queued', why: '有草稿' }],
  };
  const ok = await readWindowMap({ liveWindows: false, windowMap: mapFile, tellActivity: () => sample });
  assert.equal(ok.ok, true);
  assert.equal(ok.payload.items.length, 1);
  assert.deepEqual(ok.collab, sample);

  // tellActivity 抛错时不影响窗口列表
  const broken = await readWindowMap({ liveWindows: false, windowMap: mapFile, tellActivity: () => { throw new Error('disk fail'); } });
  assert.equal(broken.ok, true);
  assert.equal(broken.payload.items.length, 1);
  assert.deepEqual(broken.collab, { tells: [], pending: [] });
});
