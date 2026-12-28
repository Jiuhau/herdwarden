// ACP 的客户端能力里默认让底座代跑终端命令，代跑出来的进程和 AI 平级，绕过任务外壳。
// 这里连真底座（假 AI）跑一遍：看客户端收到的能力、命令进程落在谁名下、停任务收不收得掉。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeEnv, until, alive } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';

let e, s, n = 0;
before(async () => { e = await makeEnv({ tickMs: 400 }); s = await new Scheduler(e.settings).start(); }, { timeout: 120_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

// 测试进程看到的完整 PATH：任务外壳会把它还给 AI，底座自己只剩几个系统目录
const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
const wantNode = dirs.some((d) => fs.existsSync(path.join(d, 'node.exe')));

async function termcheck(account, client, model, effort) {
  const id = (await s.dispatch({ requestId: 'term-' + ++n, parent: 'main-1', parentClient: 'claude', name: '终端' + n, category: 'general',
    prompt: 'TERMCHECK', cwd: e.work, client, model, effort, account, chosenBy: 'main', reason: '测试' })).id;
  const file = path.join(e.root, 'home', account, 'proc.json');
  const report = await until(() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }, 90_000, '命令进程的报告');
  return { id, report };
}

for (const [account, client, model, effort] of [['k-one', 'kimi', 'k3', 'none'], ['g-one', 'agy', 'gemini-fake', 'high']]) {
  test(`${client}：底座不代跑终端，命令进程留在任务外壳里，停任务收得掉`, async () => {
    const { id, report } = await termcheck(account, client, model, effort);
    const calls = e.calls(account);
    assert.equal(JSON.parse(calls.find((c) => c.gotCaps)?.gotCaps ?? 'null')?.terminal, false, '客户端收到的能力里仍然让底座代跑');
    const ran = calls.findLast((c) => c.termcheck);
    assert.equal(ran?.termcheck, 'self', '命令没有由客户端自己起');
    assert.equal(report.ppid, ran.pid, '命令进程的父进程不是 AI 本体（底座代跑时它和 AI 平级）');
    assert.equal(report.priority, 10, '命令进程不是低于正常优先级');
    assert.equal(report.pathCount, dirs.length, '命令进程拿到的不是完整 PATH');
    assert.equal(report.hasNode, wantNode, '命令进程的 PATH 里找不到 node');
    assert.ok((await s.engine.host.taskProcesses(id)).some((p) => p.pid === report.pid), '命令进程不在这个任务的作业对象里');
    assert.equal((await s.stopTask({ task: id })).status.code, 'stopped');
    assert.deepEqual(await s.engine.host.taskProcesses(id), []);
    assert.equal(alive(report.pid), false, '停任务后命令进程还活着');
  });
}
