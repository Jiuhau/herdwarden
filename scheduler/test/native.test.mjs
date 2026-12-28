import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { JobHost, PYTHON, NATIVE } from '../lib/host.mjs';
import { drop, tempDir } from './temp.mjs';

const tmp = tempDir('native');
test.after(() => drop(tmp));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('等不到'); await sleep(50); } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
let n = 0;
const inst = () => `t${process.pid}x${++n}`;
// 主进程再起一个脱离父子关系的孙进程，taskkill /T 会漏掉它
const TREE = (file) => `const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'ignore'});c.unref();require('fs').writeFileSync(${JSON.stringify(file)},JSON.stringify([process.pid,c.pid]));`;
const pids = (file) => until(() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } });
const env = { ...process.env };

async function host(instance, keep = true) {
  const file = path.join(tmp, instance + '.json');
  const h = await JobHost.start({ instance, log: path.join(tmp, instance + '.log'), command: [process.execPath, '-e', TREE(file) + (keep ? 'setTimeout(()=>{},60000)' : '')], env });
  return { h, tree: await pids(file) };
}

test('正常停：后台和脱离父进程的孙进程都清掉', async () => {
  const { h, tree } = await host(inst());
  assert.ok((await h.list()).length >= 3);
  await h.stop();
  await until(() => !tree.some(alive));
});

test('外壳被强杀：系统整组清掉', async () => {
  const { h, tree } = await host(inst());
  h.crash();
  await until(() => !tree.some(alive));
});

test('后台主进程自己退出：会通知，孙进程仍可整组清', async () => {
  const i = inst(), file = path.join(tmp, i + '.json');
  const exitFile = path.join(tmp, i + '.exit');
  const h = await JobHost.start({ instance: i, log: path.join(tmp, i + '.log'), command: [process.execPath, '-e', TREE(file) + `setInterval(()=>{if(require('fs').existsSync(${JSON.stringify(exitFile)}))process.exit(3)},50)`], env });
  const exit = new Promise((r) => h.once('daemon-exit', r));
  fs.writeFileSync(exitFile, '');
  const code = await exit;
  const tree = await pids(file);
  assert.equal(code, 3); assert.ok(alive(tree[1]));
  await h.stop();
  await until(() => !tree.some(alive));
});

test('同一实例不能起两个后台', async () => {
  const i = inst(); const { h } = await host(i);
  await assert.rejects(host(i), { code: 'BUSY' });
  await h.stop();
});

function agent(instance, task, code, extra = {}) {
  return spawn(PYTHON, ['-I', '-B', path.join(NATIVE, 'agentjob.py'), instance, tmp, 'acc', '--', process.execPath, '-e', code],
    { env: { ...env, AGENT_SCHED_TASK: task, ...extra }, stdio: ['pipe', 'pipe', 'pipe'] });
}

test('任务外壳：退出码和输入输出照传，孙进程跟着清，记下进程身份', async () => {
  const file = path.join(tmp, 'a1.json');
  const c = agent(inst(), 'task-1', TREE(file) + "process.stdin.once('data',d=>{process.stdout.write('回:'+d);process.exit(7)})");
  let o = ''; c.stdout.on('data', (d) => { o += d; });
  const tree = await pids(file);
  c.stdin.write('你好'); const code = await new Promise((r) => c.on('close', r));
  assert.equal(code, 7); assert.equal(o, '回:你好');
  await until(() => !tree.some(alive));
  const run = JSON.parse(fs.readFileSync(path.join(tmp, 'runs', 'task-1', fs.readdirSync(path.join(tmp, 'runs', 'task-1'))[0]), 'utf8'));
  assert.equal(run.child.pid, tree[0]); assert.match(run.child.startedAt, /^\d+$/);
});

test('任务外壳：子进程和孙进程是低于正常优先级，外壳自身保持正常', { skip: process.platform !== 'win32' }, async () => {
  const file = path.join(tmp, 'prio.json');
  const code = `const os=require('node:os'),{spawnSync}=require('node:child_process'),fs=require('node:fs');
const g=spawnSync(process.execPath,['-e',"console.log(require('node:os').getPriority(0))"],{encoding:'utf8'});
fs.writeFileSync(${JSON.stringify(file)},JSON.stringify({wrapper:os.getPriority(process.ppid),child:os.getPriority(0),grandchild:Number(g.stdout.trim())}));`;
  const c = spawn(PYTHON, ['-I', '-B', path.join(NATIVE, 'agentjob.py'), inst(), tmp, 'acc', '--', process.execPath, '-e', code],
    { env: { ...env, AGENT_SCHED_TASK: 'task-prio' }, stdio: ['pipe', 'pipe', 'pipe'] });
  // 外层测试命令可能被 heavy-run 降为低于正常，显式把 agentjob.py 设为正常优先级以验证它不会连带自己降级
  os.setPriority(c.pid, os.constants.priority.PRIORITY_NORMAL);
  const exit = await new Promise((r) => c.on('close', r));
  assert.equal(exit, 0);
  const res = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(res.wrapper, os.constants.priority.PRIORITY_NORMAL, '任务外壳自身保持正常');
  assert.equal(res.child, os.constants.priority.PRIORITY_BELOW_NORMAL, '子进程应为低于正常');
  assert.equal(res.grandchild, os.constants.priority.PRIORITY_BELOW_NORMAL, '孙进程应继承低于正常');
});

test('任务外壳：继承来的窗口和会话变量都清掉', async () => {
  const c = agent(inst(), '', "console.log(JSON.stringify(Object.keys(process.env)))", { HERDR_PANE_ID: 'x', CLAUDE_CODE_SESSION_ID: 'x', CLAUDECODE: '1', DISPATCH_X: '1', AI_POOL_X: '1', PASEO_PASSWORD: 'x', CLAUDE_CONFIG_DIR: 'keep' });
  let o = ''; c.stdout.on('data', (d) => { o += d; }); await new Promise((r) => c.on('close', r));
  const keys = JSON.parse(o);
  assert.deepEqual(keys.filter((k) => /^(HERDR_|DISPATCH_|AI_POOL_|PASEO_|AGENT_SCHED_|CLAUDECODE|CLAUDE_CODE_SESSION)/.test(k)), []);
  assert.ok(keys.includes('CLAUDE_CONFIG_DIR'));
});

test('同一任务第二个写入方要等第一个死干净；停任务用整组停', async () => {
  const i = inst(), f1 = path.join(tmp, 'w1.json'), f2 = path.join(tmp, 'w2.json');
  const { h } = await host(i);
  agent(i, 'task-2', TREE(f1) + 'setTimeout(()=>{},60000)');
  const first = await pids(f1);
  agent(i, 'task-2', TREE(f2) + 'setTimeout(()=>{},60000)');
  await sleep(1200);
  assert.equal(fs.existsSync(f2), false, '第一个还活着，第二个不能启动');
  assert.ok((await h.taskProcesses('task-2')).some((p) => p.pid === first[0]));
  assert.deepEqual(await h.killTask('task-2'), []);
  assert.ok(!first.some(alive));
  const second = await pids(f2);
  await h.killTask('task-2');
  await until(() => !second.some(alive));
  await h.stop();
});

test('进程号对上、启动时间对不上的不杀', async () => {
  const { h, tree } = await host(inst());
  const me = (await h.list()).find((p) => p.pid === tree[0]);
  assert.deepEqual(await h.alive([me, { pid: me.pid, startedAt: '1' }]), [true, false]);
  assert.equal((await h.call('kill-exact', { pid: me.pid, startedAt: '1' })).result, 'reused');
  assert.ok(alive(me.pid));
  assert.equal((await h.call('kill-exact', me)).result, 'killed');
  await h.stop();
});

test('后台日志：两种刷屏的不记，别的原样写，退出前最后几行也在', async () => {
  const i = inst(), log = path.join(tmp, i + '.log');
  const lines = [
    { level: 30, metrics: 'x'.repeat(4000), msg: 'ws_runtime_metrics' },
    { level: 40, err: { message: 'spawn git ENOENT' }, msg: 'Git worktree discovery failed; treating directory as non-Git' },
    { level: 40, err: { message: 'spawn git EACCES' }, msg: 'Git worktree discovery failed; treating directory as non-Git' },
    { level: 50, pluginId: 'demo', msg: 'Failed to start built-in plugin' },
    { level: 40, text: '提到 "msg":"ws_runtime_metrics" 的正常内容', msg: 'handleStreamEvent: turn_failed' },
  ].map((x) => JSON.stringify(x));
  const h = await JobHost.start({ instance: i, log, env, command: [process.execPath, '-e',
    `setTimeout(()=>{for(const l of ${JSON.stringify(lines)})console.log(l);console.error('最后一行');process.exitCode=4},300)`] });
  assert.equal(await new Promise((r) => h.once('daemon-exit', r)), 4);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split(/\r?\n/), [...lines.slice(2), '最后一行']);
  await h.stop();
});

test('后台日志：超过上限换一份新的，只留上一份；换不了也照写、不卡后台', () => {
  const log = path.join(tmp, 'cap.log');
  const run = (locked) => spawnSync(PYTHON, ['-I', '-B', '-c', `
import sys, io
sys.path.insert(0, sys.argv[1])
from jobhost import pump
log = ${JSON.stringify(log)}
hold = open(log, 'rb') if ${locked ? 'True' : 'False'} else None
pump(io.BytesIO(b''.join(b'%04d\\n' % i for i in range(100))), log, 200)
`, NATIVE], { encoding: 'utf8' });
  let r = run(false); assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.statSync(log).size <= 205); assert.match(fs.readFileSync(log, 'utf8'), /0099\n$/);
  assert.ok(fs.existsSync(log + '.old'));
  fs.writeFileSync(log, 'x'.repeat(300) + '\n');
  r = run(true); assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(log, 'utf8'), /^x{300}\n0000\n[^]*0099\n$/);
});
