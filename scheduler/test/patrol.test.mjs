// 窗口巡查的定时小进程：卡死、出错、超时都不影响派活；开关缺省；测试目录不会定时跑。巡查脚本用假的。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { alive, makeEnv, sleep, until } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { relayStatus, startRelayWorker } from '../lib/relay-worker.mjs';
import { startPatrol } from '../lib/patrol.mjs';
import { loadSettings } from '../lib/settings.mjs';
import { switchOn } from '../lib/switches.mjs';

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'patrol-spawn-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })); return d; };
const script = (dir, name, body) => { const file = path.join(dir, name); fs.writeFileSync(file, body); return file; };
const pids = (file) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').map(Number); } catch { return []; } };
// 假巡查：记下自己和它起的子进程，然后挂住
const hang = (dir) => script(dir, 'hang.mjs', `import fs from 'node:fs'; import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', windowsHide: true });
fs.appendFileSync(${JSON.stringify(path.join(dir, 'pids'))}, process.pid + '\\n' + child.pid + '\\n');
setTimeout(() => {}, 120000);`);

test('开关缺省：巡查开、发送开；换了数据目录不定时跑', (t) => {
  const data = tmp(t), s = loadSettings({ data });
  assert.equal(switchOn(s, 'patrol'), true);
  assert.equal(switchOn(s, 'patrol-send'), true);
  assert.equal(s.patrolMs, 0, '测试和检查用的目录不碰本机真窗口');
  assert.equal(loadSettings({ data, patrolMs: 5000 }).patrolMs, 5000);
  assert.equal(switchOn(s, 'patrol-send', false), false);
  assert.equal(switchOn(s, 'patrol-send'), false);
});

test('命令行改开关马上生效', async (t) => {
  const dir = tmp(t), file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ data: path.join(dir, 'data') }));
  const cli = async (...a) => (await promisify(execFile)(process.execPath, ['--no-warnings', path.join(import.meta.dirname, '..', 'cli.mjs'), ...a], { windowsHide: true, env: { ...process.env, AGENT_SCHED_SETTINGS: file } })).stdout.trim();
  assert.match(await cli('patrol-send'), /：开$/);
  assert.match(await cli('patrol-send', 'off'), /真的发送.*：关$/);
  assert.match(await cli('patrol', 'off'), /窗口巡查：关$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'switches.json'), 'utf8')), { patrolSend: false, patrol: false });
  assert.match(await cli('auto-resume'), /：pi 开，claude 开，codex 开，agy 开，kimi 关$/);
  assert.match(await cli('auto-resume', 'on', 'kimi'), /kimi 开$/);
  assert.match(await cli('auto-continue', 'off', 'codex'), /：pi 开，claude 开，codex 关，agy 开，kimi 关$/);
  await assert.rejects(cli('auto-continue', 'off', 'nobody'), (e) => /客户端只能是/.test(e.stderr));
  await assert.rejects(cli('patrol', 'off', 'kimi'), (e) => /不分客户端/.test(e.stderr));
  await assert.rejects(cli('patrol-compare'), (e) => /还没有巡查记录/.test(e.stderr));
});

test('卡死的一次到时限连子进程一起结束，同时只跑一个；出错只记一行；关了不起', async (t) => {
  const dir = tmp(t), said = [], file = path.join(dir, 'pids');
  const settings = { data: path.join(dir, 'data'), patrol: true, patrolMs: 100, patrolTimeoutMs: 1500, patrolScript: hang(dir) };
  const stuck = startPatrol(settings, (m) => said.push(m));
  await until(() => pids(file).length >= 2, 30_000, '假巡查起来');
  await sleep(400);
  assert.equal(pids(file).length, 2, '上一次没完不起第二个');
  const first = pids(file);
  await until(() => !first.some(alive), 30_000, '超时后结束');
  assert.ok(said.some((m) => /超时/.test(m)));
  await until(() => pids(file).length >= 4, 30_000, '之后照常再跑');
  stuck.stop();
  await until(() => !pids(file).some(alive), 30_000, '停调度时一起收掉');

  const failing = startPatrol({ ...settings, patrolScript: script(dir, 'fail.mjs', "console.error('坏了'); process.exit(1);") }, (m) => said.push(m));
  await until(() => said.some((m) => /退出码 1：坏了/.test(m)), 30_000, '记下出错');
  await sleep(600); failing.stop();
  assert.equal(said.filter((m) => /退出码/.test(m)).length, 1, '同样的毛病不刷屏');

  switchOn(settings, 'patrol', false);
  const before = pids(file).length, off = startPatrol(settings, () => {});
  await sleep(500); off.stop();
  assert.equal(pids(file).length, before);
});

test('独立开窗超过巡查时限：巡查被结束，接力仍能写回，重复请求不开第二个', { timeout: 45000 }, async t => {
  const dir = tmp(t), data = path.join(dir, 'data'), id = randomUUID();
  const first = path.join(dir, 'first'), finished = path.join(dir, 'finished');
  const worker = script(dir, 'slow-open.mjs', `import fs from 'node:fs';
    const proof = JSON.parse(fs.readFileSync(0, 'utf8'));
    fs.appendFileSync(${JSON.stringify(first)},process.pid+'\\n');
    setTimeout(()=>fs.writeFileSync(${JSON.stringify(finished)},proof.test),3200);`);
  const patrol = script(dir, 'sender.mjs', `import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(path.join(dir,'sender-pid'))},String(process.pid));
    const msg={kind:'quota-relay',id:'${id}',sentAt:Date.now(),args:[],proof:{test:'done'},env:{}};
    process.send(msg);process.send({...msg,id:'${randomUUID()}'});
    setTimeout(()=>{},30000);`);
  const settings = { data, patrol: true, patrolMs: 90000, patrolTimeoutMs: 1800, patrolScript: patrol };
  const said = [];
  const check = startPatrol(settings, m => said.push(m), { workerOptions: { script: worker, timeout: 15000 } });
  t.after(() => check.stop());
  check.tick();
  await until(() => pids(first).length, 15000, '开窗已经启动');
  const pid = pids(path.join(dir, 'sender-pid'))[0];
  await until(() => !alive(pid), 15000, '巡查超时被杀');
  assert.ok(alive(pids(first)[0]));
  assert.ok(said.some(line => line.includes('超时')));
  await until(() => relayStatus(path.join(data,'patrol'), id)?.phase === 'offered', 15000, '独立开窗写回');
  assert.equal(fs.readFileSync(finished, 'utf8'), 'done');
  assert.equal(pids(first).length, 1);
});

test('续窗进程自己超时：结束自己的子进程并写回失败', { timeout: 30000 }, async t => {
  const dir = tmp(t), id = randomUUID(), pid = path.join(dir,'own.pid');
  const worker = script(dir,'hang-open.mjs',`import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(pid)},String(process.pid));setTimeout(()=>{},30000);`);
  startRelayWorker(dir, { id, sentAt: Date.now(), args: [], env: {}, proof: {} }, { script: worker, timeout: 2200 });
  await until(() => pids(pid).length, 10000, '已经开窗');
  await until(() => relayStatus(dir,id)?.phase === 'failed', 10000, '写回开窗失败');
  assert.ok(!alive(pids(pid)[0]));
});

test('巡查一直卡着，派活照常', async (t) => {
  const dir = tmp(t);
  const e = await makeEnv({ tickMs: 200, patrolMs: 150, patrolTimeoutMs: 60_000, patrolScript: hang(dir) });
  const s = await new Scheduler(e.settings).start();
  t.after(async () => { await s.stop({ force: true }).catch(() => {}); e.clean(); });
  await until(() => pids(path.join(dir, 'pids')).length >= 2, 30_000, '巡查起来并卡住');
  const { id } = await s.dispatch({ requestId: 'p1', parent: 'main', parentClient: 'claude', name: '照常', category: 'general', prompt: '小任务', cwd: e.work, client: 'claude', account: 'c-one', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试' });
  await until(() => s.result({ task: id }).reason && !s.store.openRun(id), 60_000, '任务做完');
  await s.stop({ force: true });
  await until(() => !pids(path.join(dir, 'pids')).some(alive), 30_000, '巡查进程收干净');
});
