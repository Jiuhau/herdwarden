// 测试自己的临时目录清不清得掉：正常结束、被打断、被强行结束后的下一次。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const box = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'temp-clean-')));
test.after(() => fs.rmSync(box, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const ENV = JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'env.mjs')).href);
/** 另起一个用例进程：建好环境目录后照 then 做。临时目录换成自己的，碰不到真的。 */
function start(then) {
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `const { makeEnv } = await import(${ENV}); const e = await makeEnv(); console.log('READY'); ${then}`],
    { env: { ...process.env, TEMP: box, TMP: box }, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const ready = new Promise((ok, no) => { child.stdout.on('data', (d) => /READY/.test(d) && ok()); child.on('exit', () => no(new Error('没跑到 READY'))); });
  return { child, ready, ended: new Promise((r) => child.on('exit', r)) };
}
const left = () => fs.readdirSync(box).filter((n) => n.startsWith('sched-')).sort();

test('正常结束没调 clean、被 Ctrl+C 打断，都不留目录', async () => {
  for (const then of ['process.exit(0)', "process.emit('SIGINT')"]) {
    const run = start(then); await run.ready; await run.ended;
    assert.deepEqual(left(), [], then);
  }
});

test('被强行结束的留给下一次清；一天以前的也清，还在跑的不动', async () => {
  const killed = start('setInterval(() => {}, 1000)'); await killed.ready;
  const live = start('setInterval(() => {}, 1000)'); await live.ready;
  killed.child.kill('SIGKILL'); await killed.ended;
  const mine = left().filter((n) => n.includes(`-${live.child.pid}-`));
  assert.equal(mine.length, 2); assert.equal(left().length, 4);
  const day = (name, hours) => { fs.mkdirSync(path.join(box, name)); const at = new Date(Date.now() - hours * 3_600_000); fs.utimesSync(path.join(box, name), at, at); };
  day('sched-home-AbCd12', 30); day('sched-XyZ789', 2); day('sched-别人的', 99); // 旧写法的名字没带进程号，只看时间
  const next = start('process.exit(0)'); await next.ready; await next.ended;
  assert.deepEqual(left(), [...mine, 'sched-XyZ789', 'sched-别人的'].sort());
  live.child.kill('SIGKILL'); await live.ended;
});
