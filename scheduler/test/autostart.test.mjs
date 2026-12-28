// 开机自启：计划任务能装能卸（用测试名、不带触发），不弹窗启动，第一次失败会重试。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { makeEnv, until, sleep } from './env.mjs';
import { TASK, install, plan, run, status, uninstall } from '../autostart.mjs';

const CLI = path.join(import.meta.dirname, '..', 'cli.mjs'), NAME = `Agent-Scheduler-Test-${process.pid}`;
let e, file;
const cli = (...args) => new Promise((r) => execFile(process.execPath, ['--no-warnings', CLI, ...args, '--json'], { env: { ...process.env, AGENT_SCHED_SETTINGS: file }, encoding: 'utf8' }, (err, out) => { let j; try { j = JSON.parse(out); } catch {} r({ code: err ? err.code : 0, j }); }));
before(async () => { e = await makeEnv(); file = path.join(e.root, 'settings.json'); const { data, registry, quota, paseoRoot, paseoPort, apiPort, requireVerified, deviceServer, notifyModule } = e.settings; fs.writeFileSync(file, JSON.stringify({ data, registry, quota, paseoRoot, paseoPort, apiPort, requireVerified, deviceServer, notifyModule })); });
after(async () => { await uninstall({ name: NAME }).catch(() => {}); await cli('shutdown', '--force'); await sleep(500); e.clean(); });

test('计划任务：装、读回、由系统启动后调度程序留在后台，卸掉后没有残留；正式那个没被装上', { timeout: 120_000 }, async () => {
  const was = await status(TASK), t = await install({ name: NAME, settingsFile: file, trigger: false }); assert.equal(t.triggers, 0); assert.match(t.execute, /pythonw\.exe$/); assert.ok(t.arguments.includes('autostart.pyw'));
  execFileSync('schtasks.exe', ['/run', '/tn', NAME], { windowsHide: true, stdio: 'ignore' });
  const h = await until(async () => { const x = await cli('health'); return x.code === 0 && x.j; }, 60_000, '起来'); assert.equal(h.guard.attached, true);
  await until(async () => (await status(NAME)).state === 'Ready', 20_000, '计划任务自己先结束'); await sleep(1500); assert.equal((await cli('health')).j.pid, h.pid, '计划任务结束不带走调度程序');
  assert.equal((await cli('shutdown')).code, 0); assert.deepEqual(await uninstall({ name: NAME }), { removed: true }); assert.equal(await status(NAME), null); assert.deepEqual(await uninstall({ name: NAME }), { removed: false }); assert.deepEqual(await status(TASK), was);
});
test('工作树里不能装正式的；别人的同名任务不动', async () => {
  await assert.rejects(install({ dir: 'X:\\x\\.worktrees\\y\\scheduler' }), /主目录/); assert.equal(plan().name, TASK);
  execFileSync('schtasks.exe', ['/create', '/tn', NAME, '/tr', 'cmd.exe /c exit', '/sc', 'once', '/st', '00:00', '/sd', '2099/01/01', '/f'], { windowsHide: true, stdio: 'ignore' });
  try { await assert.rejects(install({ name: NAME, trigger: false }), /不是这里装的/); await assert.rejects(uninstall({ name: NAME }), /不是这里装的/); } finally { execFileSync('schtasks.exe', ['/delete', '/tn', NAME, '/f'], { windowsHide: true, stdio: 'ignore' }); }
});
test('第一次没起来会再试；一直不行就弹一次通知并停', { timeout: 60_000 }, async () => {
  const toasts = [], notifier = { toast: async (m) => toasts.push(m) }, bad = path.join(e.root, 'bad.json'), reg = path.join(e.root, '后来才有.json'), s = JSON.parse(fs.readFileSync(file, 'utf8')); fs.writeFileSync(bad, JSON.stringify({ ...s, registry: reg }));
  process.env.AGENT_SCHED_SETTINGS = bad; try {
    const settings = { ...e.settings, registry: reg }; assert.equal(await run(settings, { delays: [0, 100], notifier }), false); assert.equal(toasts.length, 1); assert.match(toasts[0].text, /试了 2 次/);
    setTimeout(() => fs.copyFileSync(e.settings.registry, reg), 2500); assert.equal(await run(settings, { delays: [0, 4000, 4000], notifier }), true); assert.equal(toasts.length, 1);
    const log = fs.readFileSync(path.join(e.settings.data, 'logs', 'autostart.log'), 'utf8'); assert.match(log, /第 2 次：起来了/);
  } finally { delete process.env.AGENT_SCHED_SETTINGS; }
});
