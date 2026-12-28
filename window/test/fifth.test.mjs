// 加一家 AI，它的窗口也要能认进程、读屏、关掉：在仓库副本里加一个假的第五家，只多一个适配器和一条登记。
import './guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO } from './sandbox.mjs';

const ADAPTER = (window) => `import { existing } from './common.mjs';\n${window ? "import window from './nova-window.mjs';\n" : 'const window = {};\n'}` +
  "export default { id: 'nova', label: 'Nova', sessionEnv: ['NOVA_SESSION'], sessions: { files: (home, id) => existing([home + '/chats/' + id + '.jsonl']) }, window };\n";

function run(t, { window }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fifth-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  for (const part of ['src', 'launcher', 'scheduler', 'quota', 'window', 'package.json', 'local.json']) if (fs.existsSync(path.join(REPO, part)))
    fs.cpSync(path.join(REPO, part), path.join(root, part), { recursive: true, filter: (file) => !/\.test\.mjs$|[\\/](?:node_modules|\.sandbox)(?:[\\/]|$)/.test(file.slice(REPO.length)) });
  const agents = path.join(root, 'src', 'agents'), index = path.join(agents, 'index.mjs'), before = fs.readFileSync(index, 'utf8');
  fs.writeFileSync(path.join(agents, 'nova.mjs'), ADAPTER(window));
  fs.copyFileSync(path.join(import.meta.dirname, 'fifth', 'nova-window.mjs'), path.join(agents, 'nova-window.mjs'));
  const after = before.replace("import kimi from './kimi.mjs';", "import kimi from './kimi.mjs';\nimport nova from './nova.mjs';").replace('kimi, dsh]', 'kimi, dsh, nova]');
  assert.equal(after.match(/nova/g).length, 3);
  fs.writeFileSync(index, after);
  // 总登记里也要有它，Herdr 报的会话才认得
  const file = path.join(root, 'registry.json'), registry = JSON.parse(fs.readFileSync(path.join(REPO, 'window', 'test', 'registry.json'), 'utf8'));
  registry.clients.push({ id: 'nova', label: 'Nova', models: [{ id: 'nova-1', label: 'nova-1', efforts: [] }], modelSource: 'static', capabilities: { homeEnv: 'NOVA_HOME', defaultHome: '~/.nova', herdrSource: 'herdr:nova', efforts: [] } });
  fs.writeFileSync(file, JSON.stringify(registry));
  const r = spawnSync(process.execPath, ['--no-warnings', path.join(root, 'window', 'test', 'fifth', 'scenario.mjs'), 'nova'],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: { ...process.env, AGENTS_REGISTRY_FILE: file } });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return assert.fail(r.stdout + r.stderr); }
}

test('假第五家写了窗口：进程认得、窗口关得掉，有活和有草稿的照样不关；读屏、排队、启动提示都按它自己的写法', (t) => {
  const out = run(t, { window: true });
  assert.deepEqual([out.script, out.gateway, out.working], [[], [], ['python.exe']]);
  assert.deepEqual(out.close.slice(0, 2), ['closed', 'closed']);
  assert.deepEqual(out.close.slice(2), [['还有后台进程：python.exe'], ['输入框有草稿']]);
  assert.deepEqual(out.editor, [null, '输入框有草稿', '客户端正在执行或等待交互', 'working']);
  assert.deepEqual([out.interrupt, out.queued, out.startup], [[true, false], { texts: ['第一句', '第二句'] }, ['trust', 'login', null]]);
});

test('第五家没写它的进程长什么样：不套用别家的，关窗时说这家还不支持', (t) => {
  const out = run(t, { window: false });
  assert.deepEqual(out.script, ['nova.exe', 'nova-lsp.exe', 'nova.exe', 'cua-driver.exe']);
  assert.match(out.close[0].join('，'), /后台进程.*Nova 这家还不支持认自己的进程/);
});
