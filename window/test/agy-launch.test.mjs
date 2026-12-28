// 开 agy 窗口后的型号核对与临时窗口登记：走真实开窗命令，Herdr、号池、agy models 全是假的。
import './guarded.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sandboxRegistry } from '../bin/agents-registry.fixture.mjs';
import { AGENTS, publicScript } from '../lib/settings.mjs';

const MAIN = 'session-main', KID = '11111111-2222-4333-8444-555555555555';
// Antigravity 1.6.3 起显示名和编号可以毫无关系
const CATALOG = [['gemini-4-hydrogen-low', 'Gemini Hydrogen (Low)'], ['gemini-4-hydrogen-high', 'Gemini Hydrogen (High)'],
  ['gemini-4-carbon-low', 'Gemini Carbon (Low)'], ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)']];

function open(t, observed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const box = sandboxRegistry(dir);
  const home = path.join(dir, 'manager'), handoffs = path.join(dir, 'handoffs'), project = path.join(dir, 'project');
  const folder = path.join(handoffs, 'fixture', '试窗'), task = path.join(folder, '任务.md'), receipt = path.join(dir, 'receipt.json');
  for (const part of [home, folder, project]) fs.mkdirSync(part, { recursive: true });
  fs.writeFileSync(path.join(home, 'window.json'), JSON.stringify({ agents: AGENTS, handoffs }));
  fs.writeFileSync(task, '# 试窗\n');
  const state = path.join(dir, 'state.json');
  fs.writeFileSync(state, JSON.stringify({ calls: [], prompts: [],
    tabs: { 'w4:t1': { tab_id: 'w4:t1', workspace_id: 'w4', number: 1, label: '主窗', focused: true, pane_count: 1 } },
    panes: { 'w4:p10': { pane_id: 'w4:p10', tab_id: 'w4:t1', workspace_id: 'w4', terminal_id: 'term-main', agent: 'codex', focused: true, agent_status: 'working',
      agent_session: { kind: 'id', agent: 'codex', source: 'herdr:codex', value: MAIN } } } }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: dir, HOME: dir, TEMP: dir, TMP: dir, HERDWARDEN_HOME: home,
    AGENTS_REGISTRY_FILE: box.file, AGENT_SCHED_CLI: path.join(dir, 'none.mjs'), AI_POOL_DIR: dir, HERDR_ENV: '1', HERDR_BIN_PATH: 'fake-herdr', HERDR_WORKSPACE_ID: 'w4',
    HERDR_PANE_ID: 'w4:p10', HERDR_TAB_ID: 'w4:t1', CODEX_THREAD_ID: MAIN, NODE_NO_WARNINGS: '1',
    FLOW_ROOT: dir, FLOW_ACCOUNT: 'main-agy', FLOW_KID: KID, FLOW_AGY_HOME: box.homes['main-agy'],
    FLOW_AGY_MODELS: CATALOG.map((row) => row.join('\t')).join('\n'), FLOW_AGY_OBSERVED: JSON.stringify(observed),
    NODE_OPTIONS: `--import=${new URL('./fake-herdr.mjs', import.meta.url).href}`,
    DISPATCH_MCP_RECEIPT: receipt, DISPATCH_MCP_CHOICE: JSON.stringify({ route: { kind: 'agy', accountId: 'main-agy', model: 'gemini-4-hydrogen', effort: 'low' } }) };
  const r = spawnSync(process.execPath, [publicScript('skills/handoff/scripts/dispatch_window.mjs'), '--project', 'fixture', '--name', '试窗',
    '--category', 'general', '--task', task, '--cwd', project, '--independent', '--temporary'],
  { env, cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  const now = JSON.parse(fs.readFileSync(state, 'utf8'));
  const mark = path.join(handoffs, '.temporary-windows', encodeURIComponent('w4:p20') + '.json');
  return { r, now, mark, output: r.stderr + r.stdout };
}

test('显示名和编号对不上也照目录认出同一型号', { timeout: 180_000 }, (t) => {
  const { r, now, output } = open(t, { model: 'Gemini Hydrogen (Low)' });
  assert.equal(r.status, 0, output);
  assert.equal(now.prompts.filter(([, text]) => text.includes('请读任务')).length, 1);
  assert.equal(now.listed, 1, '开窗前换写法查一次，核对不再查');
});

test('型号被换掉或档位不同照旧拦下，临时窗口已经登记', { timeout: 180_000 }, async (t) => {
  for (const observed of [{ model: 'Claude Opus 5.5 (Low)' }, { model: 'Gemini Carbon (Low)' }, { model: 'Gemini Hydrogen (High)' },
    { model: 'Gemini Hydrogen (Low)', effort: 'high' }, { model: 'Unlisted Model' }]) {
    await t.test(JSON.stringify(observed), (t) => {
      const { r, now, mark, output } = open(t, observed);
      assert.notEqual(r.status, 0, output);
      assert.match(output, /模型或档位不一致/);
      assert.ok(!now.prompts.some(([, text]) => text.includes('请读任务')), '任务没投');
      const record = JSON.parse(fs.readFileSync(mark, 'utf8'));
      assert.deepEqual([record.window.sessionId, record.owner.sessionId], [KID, MAIN]);
    });
  }
});
