// 稳定性：一家出问题不影响别家，没接住的错误不杀全部，执行后台反复起不来会停下报警。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { makeEnv, until, sleep, alive } from './env.mjs';
import { Accounts, output } from '../lib/accounts.mjs';
import { Scheduler } from '../lib/core.mjs';
import { RuntimeClient } from '../lib/runtime-client.mjs';
import { Engine } from '../lib/engine.mjs';
import { strip } from '../install-paseo.mjs';

// 测试运行器自己也会抓没接住的错误，这里另外数一遍
const stray = []; process.on('unhandledRejection', (e) => stray.push(e));
let e, s, n = 0, agy = 'fail', reads = 0, fatal = null;
const rows = (c) => c.models.map((m) => ({ model: m.id, efforts: m.efforts }));
const listModels = (i, c) => i.client !== 'agy' ? rows(c) : (reads++, agy === 'ok' ? Promise.resolve(rows(c)) : agy === 'hang' ? new Promise(() => {}) : sleep(150).then(() => { throw new Error('没登录'); }));
before(async () => {
  e = await makeEnv({ tickMs: 300, modelRetryMs: 100, modelTimeoutMs: -4000, backendRetryMs: [0, 300, 300] });
  s = await new Scheduler(e.settings, { listModels, onFatal: (m) => { fatal = m; } }).start();
}, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const job = (prompt, extra = {}) => ({ requestId: 's' + ++n, parent: 'main-1', name: '任务' + n, category: 'general', prompt, cwd: e.work, client: 'claude', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试', ...extra });
const go = async (prompt, extra) => (await s.dispatch(job(prompt, extra))).id;
const ended = (id, ms) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, ms, '任务结束 ' + id);
const of = (id) => s.options().find((o) => o.account === id);

test('某家清单启动就失败、运行中变失败、超时：只停那家并写原因，同时在跑的别家任务做完', async () => {
  const id = await go('SLOW 6');
  // 读的同时反复列名单，正是上次把整个程序带走的情形
  for (let i = 0; i < 20; i++) { s.options(); await sleep(30); }
  await until(() => /读不到：没登录/.test(of('g-one').blocked), 5000, '启动即失败');
  agy = 'ok'; await until(() => of('g-one').available, 5000, '恢复后自己可用');
  agy = 'fail'; s.accounts.now = () => Date.now() + 11 * 60_000;
  await until(() => /读不到：没登录/.test(of('g-one').blocked ?? ''), 5000, '运行中变失败');
  agy = 'hang'; s.accounts.now = () => Date.now() + 30 * 60_000;
  await until(() => /秒没读出来/.test(of('g-one').blocked ?? ''), 5000, '超时');
  s.accounts.now = Date.now; agy = 'ok';
  assert.equal(of('c-two').available, true); assert.ok(reads > 3);
  assert.equal((await ended(id)).reason, 'done'); assert.deepEqual(stray, []);
});

test('同一家正在读时不会再起第二个读取', async () => {
  let calls = 0; const a = new Accounts(e.settings, { listModels: (i, c) => i.client === 'agy' ? (calls++, sleep(100).then(() => rows(c))) : rows(c) });
  for (let i = 0; i < 5; i++) a.options(); assert.equal(calls, 1); await a.ready();
});

test('读清单的客户端卡死：到点整串收掉，不留进程', async () => {
  const file = path.join(e.root, 'pid.txt');
  const child = `require('fs').writeFileSync(${JSON.stringify(file)},String(process.pid));setInterval(()=>{},1e3)`;
  fs.writeFileSync(path.join(e.root, 'hang.cjs'), child); fs.writeFileSync(path.join(e.root, 'hang.cmd'), `@"${process.execPath}" "${path.join(e.root, 'hang.cjs')}"\r\n`);
  await assert.rejects(output('cmd.exe', ['/d', '/c', path.join(e.root, 'hang.cmd')], 2500), /没读出来/);
  const pid = Number(fs.readFileSync(file, 'utf8')); await until(() => !alive(pid), 5000, '收掉');
});

test('排队的任务轮到时那家清单还在读：等读完再开，不算失败', async () => {
  const slow = s.accounts.options; let pending = true;
  s.accounts.options = (x) => slow.call(s.accounts, x).map((o) => o.account === 'c-two' && pending ? { ...o, available: false, pending: true, blocked: '正在读模型清单' } : o);
  const select = s.accounts.select; s.accounts.select = () => ({ account: 'c-two', client: 'claude', model: 'haiku', effort: null, how: '指定' });
  const id = await go('ECHO 等到了'); s.accounts.select = select;
  await sleep(700); assert.equal(s.store.lastRun(id), undefined); pending = false;
  assert.equal((await ended(id)).reason, 'done'); s.accounts.options = slow;
});

test('额度整份读不到按未知处理并报警；某家那行坏了只停那家', async () => {
  const good = fs.readFileSync(e.settings.quota, 'utf8'), bad = JSON.parse(good); bad.accounts['c-one'].windows = null;
  fs.writeFileSync(e.settings.quota, JSON.stringify(bad)); assert.match(of('c-one').blocked, /额度记录读不懂/); assert.equal(of('c-two').available, true);
  fs.writeFileSync(e.settings.quota, '{半截'); assert.equal(of('c-two').available, true); assert.ok(s.health().alerts.some((a) => a.kind === 'quota'));
  fs.writeFileSync(e.settings.quota, good); assert.ok(!s.health().alerts.some((a) => a.kind === 'quota'));
});

test('总登记写坏、某家入口不见了：在跑的照常做完，报警或只停那家，修好自动恢复', async () => {
  const id = await go('SLOW 4'), good = fs.readFileSync(e.settings.registry, 'utf8');
  fs.writeFileSync(e.settings.registry, '{半截'); await sleep(800);
  assert.equal(of('c-two').available, true); assert.ok(s.health().alerts.some((a) => a.kind === 'registry'));
  const broken = JSON.parse(good); broken.accounts.find((a) => a.id === 'k-one').launcher = path.join(e.root, '没有这个'); fs.writeFileSync(e.settings.registry, JSON.stringify(broken));
  assert.match(of('k-one').blocked, /入口不存在/); assert.ok(!s.health().alerts.some((a) => a.kind === 'registry'));
  assert.equal((await ended(id)).reason, 'done');
  const old = s.engine; await until(() => s.engine && s.engine !== old && s.engine.up, 40_000, '少了一家照样起来');
  assert.equal((await ended(await go('ECHO 还在'))).reason, 'done');
  fs.writeFileSync(e.settings.registry, good); await until(() => s.engine?.up && s.engine.accounts.some((a) => a.id === 'k-one'), 40_000, '修好后回来');
});

test('单个任务核对出错、消息处理出错：记报警，别的任务照常', async () => {
  const id = await go('SLOW 4'), real = s.engine.host.taskProcesses, log = s.store.touch;
  s.engine.host.taskProcesses = async () => { throw new Error('外壳没回'); }; s.store.touch = () => { throw new Error('记不上'); };
  s.now = () => Date.now() + 40_000; await sleep(1200); s.now = Date.now; s.engine.host.taskProcesses = real; s.store.touch = log;
  const kinds = s.health().alerts.filter((a) => a.kind === 'error').map((a) => a.message).join(); assert.match(kinds, /外壳没回/);
  assert.equal((await ended(id)).reason, 'done'); assert.equal(fatal, null); assert.deepEqual(stray, []);
});

test('记账库真写不了才要求退出', async () => {
  const real = s.store.probe; s.fault('试一下', new Error('小问题')); await sleep(2500); assert.equal(fatal, null);
  s.store.probe = () => '磁盘坏了'; s.fault('试一下', new Error('大问题')); await until(() => fatal, 5000, '要求退出'); assert.match(fatal, /磁盘坏了/); s.store.probe = real;
});

test('实际加载了插件：安装检查看不出来也拒绝启动', async () => {
  const dir = path.join(e.root, 'paseo'), mods = path.join(dir, 'node_modules'), from = path.join(e.settings.paseoDir, 'node_modules');
  fs.mkdirSync(path.join(mods, '@getpaseo'), { recursive: true });
  for (const m of fs.readdirSync(from)) if (m !== '@getpaseo' && !m.startsWith('.')) fs.symlinkSync(path.join(from, m), path.join(mods, m), 'junction');
  for (const m of fs.readdirSync(path.join(from, '@getpaseo'))) { const a = path.join(from, '@getpaseo', m), b = path.join(mods, '@getpaseo', m); if (m === 'server') fs.cpSync(a, b, { recursive: true }); else fs.symlinkSync(a, b, 'junction'); }
  const plug = path.join(e.root, 'extra', 'demo'); fs.mkdirSync(plug, { recursive: true });
  fs.writeFileSync(path.join(plug, 'paseo-plugin.json'), JSON.stringify({ id: 'demo', requirements: { paseo: '>=0.14.0' } })); fs.writeFileSync(path.join(plug, 'index.server.ts'), 'export default function contribute(server: any) { return () => {}; }\n');
  const boot = path.join(mods, '@getpaseo/server/dist/server/server/bootstrap.js'), t = fs.readFileSync(boot, 'utf8'), want = '?? new BuiltinPluginLoader()'; assert.equal(t.split(want).length, 2);
  fs.writeFileSync(boot, t.replace(want, () => `?? new BuiltinPluginLoader(${JSON.stringify(path.join(e.root, 'extra'))}, ['demo'])`));
  const x = await makeEnv(), a = new Accounts(x.settings), data = a.registry();
  const refused = async (want) => { const g = new Engine({ ...x.settings, paseoDir: dir }, { accounts: a.usable(data), data }); try { await assert.rejects(g.start(), (err) => { assert.equal(err.code, 'SELF_CHECK', err.message); assert.match(err.message, want); return true; }); } finally { await g.stop(); } };
  try {
    await refused(/实际加载了插件 demo/);
    fs.writeFileSync(path.join(plug, 'paseo-plugin.json'), JSON.stringify({ id: 'demo' })); await refused(/试着加载过插件 demo/);
  } finally { x.clean(); }
});

test('安装清理：名单清空、目录删掉，重复跑结果一样；名单写法变了就报错', () => {
  const root = path.join(e.root, 'fakeinstall'), server = path.join(root, 'node_modules/@getpaseo/server/dist/server'), list = path.join(server, 'server/plugins/builtin/index.js');
  fs.mkdirSync(path.join(server, 'builtin-plugins/tailscale-funnel'), { recursive: true }); fs.mkdirSync(path.dirname(list), { recursive: true });
  fs.writeFileSync(list, 'export const builtinPlugins = [\n  "tailscale-funnel",\n];\nexport const x = 1;\n');
  assert.equal(strip(root).length, 2); assert.equal(fs.readFileSync(list, 'utf8'), 'export const builtinPlugins = [];\nexport const x = 1;\n'); assert.deepEqual(strip(root), []);
  fs.writeFileSync(list, 'export const builtinPlugins = load();'); assert.throws(() => strip(root), /写法变了/);
});

test('执行后台反复起不来：按退避试满就停下报警', async t => {
  // 重开次数按调度实例在 10 分钟内累计。前面的换登记用例可能已经用掉一次，单独起一套测完整预算。
  const fresh = await makeEnv({ tickMs: 300, backendRetryMs: [0, 300, 300] });
  const scheduler = new Scheduler(fresh.settings);
  t.after(async () => { await scheduler.stop({ force: true }); fresh.clean(); });
  await scheduler.start();
  let tries = 0;
  t.mock.method(RuntimeClient.prototype, 'start', async () => { tries++; throw new Error('起不来'); });
  process.kill(scheduler.engine.host.started.child.pid);
  await until(() => scheduler.health().alerts.some(a => a.kind === 'backend'), 20_000, '报警');
  assert.equal(tries, 3);
  await sleep(1500);
  assert.equal(tries, 3);
  assert.equal(scheduler.health().ok, false);
});

test('只改启动脚本内容不触发换底座；账号配置真变且被持续任务占满超宽限期时自动排空换代，不饿死也不杀在跑任务', { timeout: 90_000 }, async (t) => {
  const fresh = await makeEnv({ tickMs: 200, reloadDrainDelayMs: 600 });
  // 单独拷一份假启动器到隔离目录里修改，避免碰仓库内的共享文件
  const customLauncher = path.join(fresh.root, 'fake-claude-local');
  fs.copyFileSync(path.join(import.meta.dirname, 'fake', 'claude.ps1'), customLauncher + '.ps1');
  fs.copyFileSync(path.join(import.meta.dirname, 'fake', 'fake-claude.mjs'), path.join(fresh.root, 'fake-claude.mjs'));
  fresh.registry.accounts.find((a) => a.id === 'c-one').launcher = customLauncher;
  fresh.saveRegistry();
  const scheduler = new Scheduler(fresh.settings);
  t.after(async () => { await scheduler.stop({ force: true }).catch(() => {}); fresh.clean(); });
  await scheduler.start();

  // 1) 改 .ps1 启动脚本及 <client>-launcher.ps1 的内容：底座不缓存脚本内容，不应停派也不应要求 drain
  fs.appendFileSync(customLauncher + '.ps1', '\n# harmless edit\n');
  fs.mkdirSync(fresh.settings.launchers, { recursive: true });
  fs.writeFileSync(path.join(fresh.settings.launchers, 'claude-launcher.ps1'), '# v1\n');
  assert.equal(scheduler.plan().action, 'restart');
  assert.deepEqual(scheduler.plan().changed, []);
  assert.equal(scheduler.options().find((o) => o.account === 'c-one').available, true);
  fs.writeFileSync(path.join(fresh.settings.launchers, 'claude-launcher.ps1'), '# v2\n');
  assert.equal(scheduler.plan().action, 'restart');
  assert.deepEqual(scheduler.plan().changed, []);

  // 2) 真改了账号配置（args），同时另一个号持续跑任务并排队：超宽限期后自动排空新任务，等在跑任务自然结束立刻换底座并恢复双边运行
  const runJob = (extra) => scheduler.dispatch({ requestId: 'rd-' + Math.random().toString(36).slice(2), parent: 'main-rd', name: '排空测试', category: 'general', prompt: 'SLOW 3', cwd: fresh.work, client: 'codex', account: 'x-one', model: 'gpt-fake', effort: 'medium', chosenBy: 'main', reason: '测试', ...extra });
  const runningId = (await runJob({ name: '在跑占槽', prompt: 'SLOW 3' })).id;
  await until(() => scheduler.store.openRun(runningId)?.phase === 'sent', 20_000, '先跑起来');
  const oldGen = scheduler.engine.generation;
  fresh.registry.accounts.find((a) => a.id === 'c-one').args = ['--new-flag'];
  fresh.saveRegistry();
  assert.deepEqual(scheduler.plan().changed, ['c-one']);
  assert.equal(scheduler.options().find((o) => o.account === 'c-one').available, false);
  // 宽限期内还没排空，超过 reloadDrainDelayMs 后进入排空模式
  await until(() => scheduler.health().pendingReload?.draining === true, 5_000, '进入排空模式');
  const heldCodex = (await runJob({ name: '新排队Codex', prompt: 'ECHO 排空后跑' })).id;
  // 排空期间在跑任务不被强杀，新排队的未改号任务被暂缓放行
  assert.equal(scheduler.view({ id: heldCodex }).status.code, 'queued');
  assert.match(scheduler.view({ id: heldCodex }).status.label, /底座排空换代中/);
  // 在跑任务自然结束后，自动完成换底座、释放排队的 Codex 任务，并让 c-one 立刻恢复可派
  const doneOf = (id) => until(() => { const r = scheduler.result({ task: id }); return r.reason && !scheduler.store.openRun(id) && r; }, 45_000, '结束 ' + id);
  assert.equal((await doneOf(runningId)).reason, 'done');
  await until(() => scheduler.engine?.up && scheduler.engine.generation !== oldGen, 30_000, '换代完成');
  assert.equal(scheduler.health().pendingReload, null);
  assert.equal(scheduler.options().find((o) => o.account === 'c-one').available, true);
  const reloadedClaude = (await runJob({ name: '换代后Claude', client: 'claude', account: 'c-one', model: 'haiku', effort: 'none', prompt: 'ECHO 换代后跑' })).id;
  assert.equal((await doneOf(heldCodex)).reason, 'done');
  assert.equal((await doneOf(reloadedClaude)).reason, 'done');
});
