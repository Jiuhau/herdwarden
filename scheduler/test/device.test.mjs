// 模拟器公用服务用替身测：一个会自己脱离的监听程序。真的那个不碰。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { makeEnv, until, alive } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';

test('公用服务先在外面立着：停任务、强杀后台、关调度程序都带不走它；已经在的不重拉', { timeout: 120_000 }, async () => {
  const e = await makeEnv(), port = await e.freePort();
  assert.equal(new Set([port, e.settings.apiPort, e.settings.paseoPort]).size, 3);
  const log = path.join(e.root, 'server.txt'), srv = path.join(e.root, 'srv.cjs'), run = path.join(e.root, 'run.cjs');
  fs.writeFileSync(srv, `require('net').createServer(()=>{}).listen(${port},'127.0.0.1',()=>require('fs').appendFileSync(${JSON.stringify(log)},process.pid+'\\n'))`);
  fs.writeFileSync(run, `require('child_process').spawn(process.execPath,[${JSON.stringify(srv)}],{detached:true,stdio:'ignore'}).unref();setTimeout(()=>{},500)`);
  e.settings.deviceServer = { port, ensure: ['node', run] };
  const s = await new Scheduler(e.settings).start(); const pid = Number(fs.readFileSync(log, 'utf8').trim());
  try {
    assert.ok(!(await s.engine.host.list()).some((p) => p.pid === pid), '不能在作业对象里');
    const go = async (n) => { const t = await s.dispatch({ requestId: n, parent: 'p', name: n, category: 'g', prompt: 'SLOW 60', cwd: e.work, client: 'claude', model: 'haiku', effort: 'none', chosenBy: 'main', reason: 't' }); await until(() => s.store.session(t.id)); return t.id; };
    await s.stopTask({ task: await go('a') }); assert.ok(alive(pid));
    await go('b'); const old = s.engine; process.kill(old.host.started.child.pid); await until(() => s.engine !== old && s.engine.up, 40_000); assert.ok(alive(pid));
    await s.stop({ force: true }); assert.ok(alive(pid)); assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1, '只拉起过一次');
  } finally { process.kill(pid); await s.stop({ force: true }).catch(() => {}); e.clean(); }
});
