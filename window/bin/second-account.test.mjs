// 同家第二个号（样例：第二个 agy 号）在派活、起名、会话读取、额度判断里都认得。
// 自动交接在 auto_handoff.test.mjs，重启恢复在 agy-account.test.mjs，接入检查在 maintenance/tests/test_access.py。
import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { putTranscript, sandboxRegistry } from './agents-registry.fixture.mjs';

const SID = '11111111-2222-4333-8444-555555555555';
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'second-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, ...sandboxRegistry(dir) };
}
const at = (file) => JSON.stringify(pathToFileURL(fileURLToPath(new URL(file, import.meta.url))).href);
function inSandbox(box, code) {
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code],
    { encoding: 'utf8', env: { ...process.env, USERPROFILE: box.dir, AGENTS_REGISTRY_FILE: box.file, ANTIGRAVITY_APP_DATA_DIR: '', CODEX_HOME: '', KIMI_CODE_HOME: '', CLAUDE_CONFIG_DIR: '' } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('起名读回：到会话所在的号里找，两个号都有就算没核实', (t) => {
  const box = setup(t);
  const read = () => inSandbox(box, `import {nativeReadback} from ${at('./window-naming.mjs')}; console.log(JSON.stringify(nativeReadback({client:'agy',sessionId:'${SID}'})))`);
  const put = (account) => {
    const file = path.join(box.homes[account], 'antigravity-cli', 'annotations', SID + '.pbtxt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'title: "第二个号的窗口"\n');
  };
  assert.deepEqual(read(), { title: null });
  put('team-agy');
  assert.deepEqual(read(), { title: '第二个号的窗口' });
  put('main-agy');
  assert.deepEqual(read(), { title: null });
});

test('会话读取：投递回执和接手都读到第二个号的记录', (t) => {
  const box = setup(t);
  const file = putTranscript(box.homes, 'agy', 'team-agy', SID, '{"type":"USER_INPUT"}\n');
  const out = inSandbox(box, `import {sessionLogFor,captureCursor} from ${at('./dispatch-native-evidence.mjs')};
    const child={client:'agy',sessionId:'${SID}'}; console.log(JSON.stringify({log:sessionLogFor(child,process.env),cursor:captureCursor(child)}))`);
  assert.equal(path.resolve(out.log).toLowerCase(), fs.realpathSync.native(file).toLowerCase());
  assert.equal(out.cursor.offset, fs.statSync(file).size);
});

test('派活：点名第二个号时带上它的目录和登录开关；不点名不会选到它', (t) => {
  const box = setup(t), task = path.join(box.dir, '任务.md'), preload = path.join(box.dir, 'mock.mjs');
  fs.writeFileSync(task, '# 样例\n');
  const pane = { pane_id: 'w4:p10', tab_id: 'w4:t1', workspace_id: 'w4', terminal_id: 'term', agent: 'codex',
    agent_session: { kind: 'id', agent: 'codex', source: 'herdr:codex', value: 'session-one' } };
  fs.writeFileSync(preload, `import proc from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
    proc.spawnSync = (bin, args) => {
      const ok = (value) => ({ status: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value) });
      if (args.includes('quota')) return ok([]);
      if (args.at(-1) === 'models') return ok('gemini-4-neon-high\\tx\\ngemini-4-neon-medium\\tx');
      if (bin !== 'mock-herdr') throw Error('unexpected ' + bin + ' ' + args.join(' '));
      const op = args.slice(0, 2).join(' ');
      const result = { 'pane current': { pane: ${JSON.stringify(pane)} }, 'pane get': { pane: ${JSON.stringify(pane)} }, 'pane list': { panes: [] },
        'workspace list': { workspaces: [{ label: 'fixture', workspace_id: 'w4' }] }, 'tab list': { tabs: [] } }[op];
      if (!result) throw Error('unexpected herdr ' + op);
      return ok({ result });
    }; syncBuiltinESMExports();`);
  const script = fileURLToPath(new URL('../skills/handoff/scripts/dispatch_window.mjs', import.meta.url));
  const run = (choice) => {
    const r = spawnSync(process.execPath, ['--no-warnings', '--import', pathToFileURL(preload).href, script, '--project', 'fixture', '--name', '样例',
      '--task', task, '--cwd', box.dir, '--category', 'ui', '--independent', '--dry-run'], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      USERPROFILE: process.env.USERPROFILE, AGENTS_REGISTRY_FILE: box.file, HERDR_ENV: '1', HERDR_PANE_ID: 'w4:p10', HERDR_WORKSPACE_ID: 'w4', HERDR_TAB_ID: 'w4:t1',
      HERDR_BIN_PATH: 'mock-herdr', CODEX_THREAD_ID: 'session-one', DISPATCH_MCP_RECEIPT: path.join(box.dir, 'receipt.json'), DISPATCH_MCP_CHOICE: JSON.stringify(choice) } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const model = 'gemini-4-neon', flag = '--gemini_dir=' + box.homes['team-agy'];
  const named = run({ route: { kind: 'agy', accountId: 'team-agy', model, effort: 'high' } });
  assert.deepEqual(named.args, [flag, '--model', model, '--effort', 'high']);
  assert.ok(named.tabArgs.includes('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true'));
  assert.ok(named.tabArgs.includes('AI_POOL_ACCOUNT=team-agy'));
  // 装新版那一刻正在开窗的旧进程只给了条件、没给定好的号：照样开得成，不点名不会选到第二个号
  const old = run({ model, effort: 'high' });
  assert.equal(old.route.accountId, 'main-agy');
  assert.ok(!old.args.some((arg) => arg.startsWith('--gemini_dir')));
  assert.ok(!old.tabArgs.some((arg) => arg.startsWith('AGY_CLI_')));
});
