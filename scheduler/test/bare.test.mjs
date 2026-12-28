// 精简环境：没有模拟器服务、没有登记专线、找不到 Herdr，也没有派活指南和分工，照样能启动、派活、收尾。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { home } from './setup.mjs';

const file = path.join(home, 'config.json');
const { scheduler: { paseoRoot, python, agents, launchers } } = JSON.parse(fs.readFileSync(file, 'utf8'));
// 只留装在哪，其余全用默认
fs.writeFileSync(file, JSON.stringify({ scheduler: { paseoRoot, python, agents, launchers } }));
// 从 PATH 和环境里拿掉 Herdr，后面找它的都找不到
process.env.PATH = process.env.PATH.split(';').filter((dir) => !['herdr.exe', 'herdr.cmd'].some((name) => fs.existsSync(path.join(dir, name)))).join(';');
for (const key of Object.keys(process.env)) if (/^(?:HERDR_|HERDWARDEN_(?!HOME$|WRITE_GUARD$))/i.test(key)) delete process.env[key];

test('只写了安装位置也能启动、派活、收尾；工具说明里没有本机内容', { timeout: 90_000 }, async (t) => {
  const { makeEnv, until } = await import('./env.mjs');
  const { Scheduler } = await import('../lib/core.mjs');
  const { TOOLS } = await import('../mcp.mjs');
  const { createIdentity } = await import('../lib/whoami.mjs');
  const { loadSettings } = await import('../lib/settings.mjs');
  const plain = loadSettings();
  assert.deepEqual([plain.data, plain.deviceServer, plain.lines, plain.guide], [path.join(home, 'scheduler'), null, [], null]);
  assert.doesNotMatch(JSON.stringify(TOOLS), /[A-Z]:[\\/]/);

  const e = await makeEnv({ tickMs: 300 });
  const s = new Scheduler(e.settings, { env: { ...process.env } });
  t.after(async () => { await s.stop({ force: true }).catch(() => {}); e.clean(); });
  await s.start();
  assert.equal(s.lines.size, 0);
  assert.equal(s.options({ category: 'dev' }).accounts?.length ?? 1, s.options().accounts?.length ?? 1);
  const { id } = await s.dispatch({ requestId: 'bare', parent: 'main', parentClient: 'claude', name: '精简', category: 'dev', prompt: 'ECHO 好', cwd: e.work,
    client: 'claude', account: 'c-one', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试' });
  const result = await until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, 40_000, '任务结束');
  assert.equal(result.reason, 'done');

  // 主窗是谁：Claude 照自己的会话编号认，用不着 Herdr
  const who = await createIdentity({ env: { CLAUDE_CODE_SESSION_ID: 'bare-main' }, chain: async () => [{ pid: 1, name: 'claude.exe' }] })();
  assert.deepEqual(who, { client: 'claude', sessionId: 'bare-main', name: null, pane: null });
});
