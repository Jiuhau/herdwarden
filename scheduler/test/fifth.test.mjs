// 加一家 AI 只要一个适配器（带它的额度来源）和一条登记：在仓库副本里加一个假的第五家，别的代码一行不改。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { spawn } from 'node:child_process';
import { drop, tempDir } from './temp.mjs';

const REPO = path.join(import.meta.dirname, '..', '..'), HERE = path.join(import.meta.dirname, 'fifth');
function copyRepo(root) {
  for (const part of ['src', 'launcher', 'scheduler', 'quota', 'window', 'package.json']) fs.cpSync(path.join(REPO, part), path.join(root, part), { recursive: true,
    filter: (file) => !/\.test\.mjs$|[\\/](?:node_modules|\.sandbox)(?:[\\/]|$)/.test(file.slice(REPO.length)) });
  fs.copyFileSync(path.join(HERE, 'nova.mjs'), path.join(root, 'src/agents/nova.mjs'));
  fs.copyFileSync(path.join(HERE, 'nova-quota.mjs'), path.join(root, 'quota/lib/sources/nova.mjs'));
  const index = path.join(root, 'src/agents/index.mjs'), before = fs.readFileSync(index, 'utf8');
  const after = before.replace("import kimi from './kimi.mjs';", "import kimi from './kimi.mjs';\nimport nova from './nova.mjs';").replace('kimi, dsh]', 'kimi, dsh, nova]');
  assert.equal(after.match(/nova/g).length, 3);
  fs.writeFileSync(index, after);
}

test('假第五家：名单能列、能派后台任务、额度能读、信任和会话归属认得出；没写的能力都说「还不支持」，窗口写成空对象也不抛错', { timeout: 150_000 }, async (t) => {
  const root = tempDir('fifth');
  t.after(() => drop(root));
  copyRepo(root);
  const child = spawn(process.execPath, ['--no-warnings', path.join(root, 'scheduler/test/fifth/scenario.mjs')], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '', err = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { text += d; }); child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
  await new Promise((r) => child.on('close', r));
  let out; try { out = JSON.parse(text.trim().split('\n').at(-1)); } catch { assert.fail(text + err); }
  assert.equal(out.error, undefined); assert.equal(out.window, undefined);
  assert.deepEqual(out.quota, [70, 60]);
  assert.deepEqual(out.option, { available: true, models: ['nova-1'] });
  assert.equal(out.task.reason, 'done'); assert.equal(out.task.account, 'n-one'); assert.match(out.task.text, /FAKE-ACP .*你好/);
  assert.equal(out.owner, 'n-one'); assert.equal(out.stranger, null);
  assert.deepEqual(out.trust, ['none', 'carried', 'already']);
  assert.match(out.open.error, /Nova 这家还不支持开独立窗口/);
  assert.match(out.handoff.error, /Nova 这家还不支持自动交接/); assert.match(out.handoffTo.error, /Nova 这家还不支持自动交接/);
  assert.match(out.tell.ok.detail, /Nova 这家还不支持往窗口里投话/);
  assert.match(out.message.error, /Nova 这家还不支持往窗口里投话，没发/);
  assert.match(out.stop.reason, /Nova 这家还不支持按停/);
  assert.equal(out.name.ok.status, 'unsupported');
  assert.equal(out.keys, 0, '没支持的窗口一个键都不能送');
  // 窗口写成空对象、没写会话变量：答「不知道」或「还不支持」，不抛代码错误
  assert.deepEqual(out.read, { ok: { text: '', settings: { ctx: null }, title: null, blank: 'unknown', ended: false, event: 'unknown' } });
  for (const { error } of out.old) assert.match(error, /Nova 这家还不支持核对窗口里有没有新输入，保留原窗/);
  assert.deepEqual(out.callers, [{ ok: ['w1:p1', false] }, { ok: ['w1:p1', false] }]);
});
