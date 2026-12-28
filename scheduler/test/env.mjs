// 测试环境：独立数据目录、独立端口、假登记、假额度。不碰正式数据，也不联网。
import fs from 'node:fs'; import net from 'node:net'; import path from 'node:path';
import { randomInt } from 'node:crypto';
import './setup.mjs';
import { drop, tempDir } from './temp.mjs';
import { loadSettings } from '../lib/settings.mjs';
const HOME_ENV = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', kimi: 'KIMI_CODE_HOME' };
const FAKE = path.join(import.meta.dirname, 'fake');
// Windows 可能立刻复用刚归还的动态端口。选动态范围外的候选，探测 TCP 可用性，
// 用同名管道在测试进程间保留分配，直到整个用例（包括多次重启）结束。
const listen = (server, ...args) => new Promise((ok, no) => server.once('error', no).listen(...args, ok));
async function reservePort(leases) {
  for (let i = 0; i < 100; i++) {
    const port = randomInt(20000, 48000);
    const lease = net.createServer(c => c.destroy()), probe = net.createServer(c => c.destroy());
    try {
      await listen(lease, '\\\\.\\pipe\\agent-scheduler-test-port-' + port);
      await listen(probe, port, '127.0.0.1');
      await new Promise(ok => probe.close(ok));
      leases.push(lease.unref());
      return port;
    } catch (err) {
      if (lease.listening) lease.close();
      if (!['EADDRINUSE', 'EACCES'].includes(err.code)) throw err;
    }
  }
  throw new Error('分配隔离测试端口失败');
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const until = async (fn, ms = 30_000, what = '条件') => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('等不到：' + what); await sleep(60); } };
export async function makeEnv(override = {}) {
  const root = tempDir();
  const home = (n) => { const p = path.join(root, 'home', n); fs.mkdirSync(p, { recursive: true }); return p; };
  const acc = (id, client, launcher, dispatch, extra = {}) => ({ id, client, label: id, command: id, launcher: path.join(FAKE, launcher), home: home(id), args: [], env: HOME_ENV[client] ? { [HOME_ENV[client]]: home(id) } : {}, route: 'direct', quotaSource: 'x', dispatch, confirmRule: null, access: { rules: false, skills: false, hooks: false, mcp: [] }, ...extra });
  const client = (id, homeEnv, models) => ({ id, label: id, capabilities: { dispatch: true, homeEnv, efforts: ['low', 'medium', 'high'], effortFlag: true, defaultModel: models[0].id, meteredModelPrefix: 'gemini-' }, models, modelSource: 'static' });
  const haiku = [{ id: 'haiku', efforts: [] }, { id: 'sonnet', efforts: ['low', 'medium', 'high'] }];
  const registry = { schema: 1, clients: [client('claude', 'CLAUDE_CONFIG_DIR', haiku), client('codex', 'CODEX_HOME', [{ id: 'gpt-fake', efforts: ['medium'] }]), client('agy', null, [{ id: 'gemini-fake', efforts: ['high'] }]), client('kimi', 'KIMI_CODE_HOME', [{ id: 'k3', efforts: [] }])],
    accounts: [acc('c-one', 'claude', 'claude', 'auto'), acc('c-two', 'claude', 'claude', 'auto'), acc('c-named', 'claude', 'claude', 'named'), acc('c-off', 'claude', 'claude', 'off'),
      acc('x-one', 'codex', 'codex', 'auto'), acc('g-one', 'agy', 'acp', 'auto', { env: { FAKE_HOME: home('g-one') } }), acc('k-one', 'kimi', 'acp', 'auto', { env: { KIMI_CODE_HOME: home('k-one'), FAKE_HOME: home('k-one') } })] };
  const file = path.join(root, 'registry.json'); fs.writeFileSync(file, JSON.stringify(registry));
  const quotaFile = path.join(root, 'quota.json');
  const quota = (rows = {}) => fs.writeFileSync(quotaFile, JSON.stringify({ schema: 1, generatedAt: Date.now(), accounts: Object.fromEntries(registry.accounts.map((a) => [a.id, { status: 'ok', observedAt: Date.now(), reason: null, groups: null,
    windows: [{ key: 'five_hour', label: '5 小时', state: 'known', remainingPercent: rows[a.id] ?? 80, resetsAt: Date.now() + 3.6e6 }, { key: 'week', label: '本周', state: 'known', remainingPercent: rows[a.id] ?? 80, resetsAt: Date.now() + 3.6e8 }] }])) }));
  quota();
  const work = path.join(root, 'work'); fs.mkdirSync(work);
  const leases = [], freePort = () => reservePort(leases);
  // 看板各用各的：一份测试写了看板，不该影响同进程里别的测试
  const settings = loadSettings({ data: path.join(root, 'data'), registry: file, quota: quotaFile, board: path.join(root, 'board.json'), paseoPort: await freePort(), apiPort: await freePort(), requireVerified: false, scanBlocksMs: 0, patrolMs: 0, deviceServer: null, notifyModule: null, notifyDelayMs: 50, notifyRetryMs: [300, 600], ...override });
  const calls = (id) => { try { return fs.readFileSync(path.join(root, 'home', id, 'fake.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  // 名单里同家有两个自动号，当作用户已经同意；没写过开关时的默认在 defaults.test.mjs 里测
  fs.mkdirSync(settings.data, { recursive: true });
  fs.writeFileSync(path.join(settings.data, 'switches.json'), JSON.stringify({ autoContinue: true, multiAccount: { claude: '2026-12-22T00:00:00.000Z', agy: '2026-12-22T00:00:00.000Z' } }));
  return { root, work, settings, registry, freePort, saveRegistry: () => fs.writeFileSync(file, JSON.stringify(registry)), quota, calls,
    clean: () => {
      for (const lease of leases.splice(0)) lease.close();
      drop(root);
    } };
}
