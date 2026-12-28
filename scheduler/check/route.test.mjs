// 线路检查：真实启动入口的副本，只把最后启动的程序换成假的。要求各条线路都就绪，全程不发任何 AI 请求。
// 哪些入口文件、把哪一行换成什么，由管家配置的 scheduler.check.entries 登记，替换内容里可以写：
//   {node} 本机的 node，{fake} 假程序目录，{dir} 副本目录，{bin} 启动脚本目录，{registry} 测试用的总登记
import './local.mjs';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { makeEnv, until, sleep } from '../test/env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { adapters } from '../lib/adapters.mjs';
import { registry as reg } from '../lib/shared.mjs';
import { loadConfig } from '../../src/config.mjs';

const HOME = os.homedir(), FAKE = path.join(import.meta.dirname, '..', 'test', 'fake');
const { registry: { file: REGISTRY }, scheduler: { agents: AGENTS, launchers: BIN, check: { entries: ENTRIES } } } = loadConfig();
const skip = ENTRIES?.length ? false : '没登记要检查的入口';
// 不放 git：后台本来就会找它，正式环境的 PATH 里没有，所以碰不到用户仓库
const NAMES = ['claude', 'codex', 'agy', 'gemini', 'kimi', 'kimia', 'opencode', 'copilot', 'cursor-agent', 'goose', 'hermes', 'omp', 'pi', 'muse', 'fx', 'gh'];
let e, s, dir, bait, env, list, watcher; const outside = new Set(); let n = 0;

// 入口脚本变了、找不到要替换的那一行，就直接判不过，提醒来更新这里
const patch = (from, to, changes) => {
  let t = fs.readFileSync(from, 'utf8').replace(/^\uFEFF/, '');
  for (const [a, b] of changes) { assert.equal(t.split(a).length, 2, `${from} 变了，找不到唯一的「${a}」`); t = t.replace(a, () => b); }
  fs.writeFileSync(to, /\.ps1$/.test(to) ? '\uFEFF' + t : t.replace(/\r?\n/g, '\r\n'));
};
const homesOf = (d) => Object.fromEntries(d.accounts.map((a) => [a.id, a.home]));
const snapshot = () => [path.join(AGENTS, 'skills'), path.join(HOME, '.claude', 'skills'), path.join(HOME, '.codex', 'skills'), path.join(HOME, '.gemini', 'config', 'skills')].map((d) => { try { return d + ':' + fs.readdirSync(d).sort().join(','); } catch { return d + ':-'; } }).join('\n');
let skillsBefore;

before(async () => {
  if (skip) return;
  skillsBefore = snapshot();
  e = await makeEnv({ tickMs: 500 });
  dir = path.join(e.root, 'entry'); bait = path.join(e.root, 'bait'); fs.mkdirSync(dir); fs.mkdirSync(bait);
  const csc = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(csc, ['/nologo', '/out:' + path.join(bait, 'x.exe'), path.join(import.meta.dirname, 'canary.cs')]);
  for (const name of NAMES) fs.copyFileSync(path.join(bait, 'x.exe'), path.join(bait, name + '.exe'));

  // 登记照抄正式的，只换目录和入口
  const real = structuredClone(reg.loadRegistry(REGISTRY).data);
  const models = { claude: [{ id: 'haiku', efforts: [] }], codex: [{ id: 'gpt-fake', efforts: ['medium'] }], agy: [{ id: 'gemini-fake', efforts: ['high'] }], kimi: [{ id: 'k3', efforts: [] }] };
  for (const c of real.clients) if (models[c.id]) { c.models = models[c.id]; c.modelSource = 'static'; }
  for (const a of real.accounts) {
    const key = real.clients.find((c) => c.id === a.client).capabilities.homeEnv, old = a.home;
    a.home = path.join(e.root, 'home', a.id); fs.mkdirSync(a.home, { recursive: true });
    a.args = a.args.map((x) => x.replace(path.normalize(old), a.home));
    a.env = { ...a.env, ...(key ? { [key]: a.home } : {}), FAKE_HOME: a.home };
    // 假账号仍须走真实入口和线路；派活开关、排班用固定测试值。
    if (a.launcher && adapters[a.client]) { a.dispatch = 'auto'; delete a.schedule; }
    a.confirmRule = null;
    if (a.launcher && adapters[a.client]) a.launcher = path.join(dir, a.client);
  }
  const file = e.settings.registry; fs.writeFileSync(file, JSON.stringify(real));
  assert.notDeepEqual(homesOf(real), homesOf(reg.loadRegistry(REGISTRY).data));

  const words = { node: process.execPath, fake: FAKE, dir, bin: BIN, registry: file };
  for (const entry of ENTRIES) patch(entry.file, path.join(dir, path.basename(entry.file)),
    entry.replace.map(([from, to]) => [from, to.replace(/\{(node|fake|dir|bin|registry)\}/g, (_, key) => words[key])]));

  const quota = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8')); for (const a of real.accounts) quota.accounts[a.id] = quota.accounts['c-one']; fs.writeFileSync(e.settings.quota, JSON.stringify(quota));
  env = { ...process.env, AGENTS_REGISTRY_FILE: file, PATH: bait + ';' + process.env.PATH }; delete env.Path;
  e.settings.daemonPath = bait; // 诱饵也放进后台自己的 PATH，看它会不会自己去找
  s = await new Scheduler(e.settings, { env }).start();
  list = s.accounts.usable();
  assert.equal(s.plan().action, 'restart', JSON.stringify(s.plan()));
  // 后台自己不该连外网
  let busy = false;
  watcher = setInterval(() => { if (busy) return; busy = true; try { const pid = String(s.engine.host.started.child.pid);
    for (const l of execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true }).split('\n')) { const [, , to, , p] = l.trim().split(/\s+/); if (p === pid && to && !/^(127\.|0\.0\.0\.0|\[::)/.test(to)) outside.add(to); } } catch {} busy = false; }, 400);
}, { timeout: 120_000 });
after(async () => { clearInterval(watcher); await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const go = async (a, prompt) => { const m = { claude: ['haiku', 'none'], codex: ['gpt-fake', 'medium'], agy: ['gemini-fake', 'high'], kimi: ['k3', 'none'] }[a.client];
  return (await s.dispatch({ requestId: 'c' + ++n, parent: 'check', name: '检查 ' + a.id, category: 'check', prompt, cwd: e.work, client: a.client, account: a.id, model: m[0], effort: m[1], chosenBy: 'user', userQuote: '检查', reason: '检查' })).id; };
const ended = (id) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, 60_000, '结束');

test('每个账号：列模型、检测版本、新建、停、续跑、重开后台再续，都落到自己的目录', { timeout: 400_000, skip }, async () => {
  assert.ok(list.length >= 5, '正式登记里能用的账号都要测到');
  const ids = {};
  for (const a of list) {
    await s.engine.call('models', a.id).catch(() => {});
    const id = ids[a.id] = await go(a, 'SLOW 30'); await until(() => s.store.session(id), 40_000, a.id + ' 会话');
    await s.stopTask({ task: id });
    await s.resume({ task: id, text: 'ECHO 续', requestId: 'cr' + a.id });
    assert.equal((await ended(id)).reason, 'done', a.id + JSON.stringify(s.result({ task: id })));
  }
  const old = s.engine; process.kill(old.host.started.child.pid); await until(() => s.engine !== old && s.engine.up, 60_000, '后台重开');
  for (const a of list) { await s.resume({ task: ids[a.id], text: 'ECHO 再续', requestId: 'cq' + a.id }); assert.equal((await ended(ids[a.id])).reason, 'done', a.id); }
  for (const a of list) {
    const calls = e.calls(a.id), starts = calls.filter((c) => c.call === 'start'); assert.ok(starts.length >= 3, `${a.id} 只启动了 ${starts.length} 次`);
    const proxied = (c) => c.env.some((k) => /^https?_proxy$/i.test(k));
    for (const c of starts) assert.equal(proxied(c), a.route !== 'direct', `${a.id} 的线路变量不对：${c.env}`);
    if (a.client === 'claude') assert.ok(starts.some((c) => c.resume === s.store.session(ids[a.id])));
  }
});
test('Claude、Kimi 明确指定账号：不写目录信任，变量不往下传；账号认不出、和目录对不上都拒绝', { skip }, () => {
  const claude = list.filter((a) => a.client === 'claude'), kimi = list.find((a) => a.client === 'kimi'); assert.ok(claude.length >= 2);
  for (const a of claude) { const f = path.join(a.home, '.claude.json'), json = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; assert.equal(json?.projects?.[e.work.replaceAll('\\', '/')], undefined, a.id + ' 写了目录信任'); assert.ok(e.calls(a.id).every((c) => !c.env?.includes('CLAUDE_ACCOUNT'))); }
  const start = (client, vars) => { const clean = Object.fromEntries(Object.entries(env).filter(([k]) => !/^(CLAUDE|KIMI_|HERDR_|HERDWARDEN_(?!WRITE_GUARD$)|AGENT_TASK_)/.test(k)));
    return spawnSync('pwsh.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, client === 'claude' ? 'claude.ps1' : 'kimi-launcher.ps1'), '--version'], { env: { ...clean, ...vars }, encoding: 'utf8', windowsHide: true, input: '' }); };
  const count = () => [...claude, kimi].map((a) => e.calls(a.id).length), before = count(), refuse = (r, want) => { assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, want); assert.equal(r.stdout.trim(), ''); };
  refuse(start('claude', { CLAUDE_ACCOUNT: '没有这个' }), /没有这个 Claude 账号/); refuse(start('claude', { CLAUDE_ACCOUNT: claude[0].id, CLAUDE_CONFIG_DIR: claude[1].home }), /没有启动/); refuse(start('claude', { AGENT_TASK_ID: 'x' }), /没写明/);
  refuse(start('kimi', { KIMI_ACCOUNT: '没有这个' }), /没有这个 Kimi 账号/); refuse(start('kimi', { AGENT_TASK_ID: 'x' }), /没写明/); assert.deepEqual(count(), before, '拒绝时不能启动任何客户端');
  for (const a of [...claude, kimi]) assert.equal(s.engine.identity[a.id], a.id);
});
test('查额度直接被拒，不起任何程序', { skip }, async () => {
  const count = () => list.reduce((x, a) => x + e.calls(a.id).filter((c) => c.call).length, 0), before = count();
  const r = await s.engine.call('usage').catch((x) => ({ error: x.message }));
  await sleep(1500); assert.equal(count(), before); assert.ok(!JSON.stringify(r ?? {}).match(/remaining|percent/i), JSON.stringify(r)); assert.ok(r?.error || !r?.providers?.length, JSON.stringify(r));
});
test('诱饵一次都没被叫到；后台没连外网；技能目录没被动过', { skip }, () => {
  assert.equal(fs.existsSync(path.join(bait, 'hits.txt')) ? fs.readFileSync(path.join(bait, 'hits.txt'), 'utf8') : '', '');
  assert.deepEqual([...outside], []); assert.equal(snapshot(), skillsBefore);
});
