// 只装一家 AI 的机器：herdr-setup 写出的名单要过得了校验，窗口工具和后台派活的入口要起得来。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { npmClient } from './helpers/fake-ai.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const at = (name) => pathToFileURL(path.join(REPO, name)).href;

/** 临时的用户目录和数据目录里跑一段代码，返回它打印的 JSON。 */
function run(dir, code, env = {}) {
  const base = Object.fromEntries(['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'HERDWARDEN_WRITE_GUARD'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const out = execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { encoding: 'utf8', windowsHide: true, timeout: 60_000, cwd: dir,
    env: { ...base, USERPROFILE: dir, HOME: dir, APPDATA: dir, LOCALAPPDATA: dir, TEMP: dir, TMP: dir, HERDWARDEN_HOME: path.join(dir, 'manager'), ...env } });
  return JSON.parse(out.trim().split('\n').at(-1));
}

for (const client of ['claude', 'codex', 'agy', 'kimi']) {
  test(`只装了 ${client}：名单过校验，窗口工具起得来`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, `${client}.cmd`), '@echo off\r\n');
    const made = run(dir, `const s = await import(${JSON.stringify(at('bin/herdr-setup.mjs'))}); const next = s.plan(); s.apply(next); console.log(JSON.stringify(next.registry.accounts.map((a) => a.id)));`, { PATH: bin });
    assert.deepEqual(made, [`main-${client}`]);
    const got = run(dir, `const reg = await import(${JSON.stringify(at('window/bin/agents-registry.mjs'))});
      await import(${JSON.stringify(at('window/mcp/window-dispatch/worker.mjs'))});
      console.log(JSON.stringify({ env: reg.accountEnv('main-${client}', { env: { CLAUDE_CONFIG_DIR: 'C:/other' } }) }));`, { PATH: bin });
    // Claude 的默认账号开出来不带目录变量，继承来的清掉；别家照带
    if (client === 'claude') assert.deepEqual(got.env, { CLAUDE_CONFIG_DIR: '' });
    if (client === 'codex') assert.equal(path.resolve(got.env.CODEX_HOME), path.join(dir, '.codex'));
  });
}

test('再加一个同家账号：先看说明，不同意只用第一个，同意、撤销都能单独做', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  for (const name of ['codex', 'agy']) npmClient(bin, name);
  const base = Object.fromEntries(['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'HERDWARDEN_WRITE_GUARD'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const setup = (...args) => execFileSync(process.execPath, ['--no-warnings', path.join(REPO, 'bin', 'herdr-setup.mjs'), ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], cwd: dir,
    env: { ...base, PATH: `${bin};${path.dirname(process.execPath)}`, USERPROFILE: dir, HOME: dir, APPDATA: dir, LOCALAPPDATA: dir, TEMP: dir, TMP: dir, HERDWARDEN_HOME: path.join(dir, 'manager') } });
  const read = (name) => JSON.parse(fs.readFileSync(path.join(dir, 'manager', name), 'utf8'));
  const RISK = '本工具非各厂商官方产品，只用于你本人的账号。多账号轮换、超限换号和无人值守运行可能违反服务条款，导致限流或封号。开启前请自行阅读所用服务的现行条款。';
  setup('--apply');
  // 名单里这家的第一个账号已经接好了规则和技能
  const roster = read('accounts.json'), access = { rules: true, skills: true, hooks: false, mcp: ['agent_control'] };
  Object.assign(roster.accounts.find((a) => a.id === 'main-codex'), { access, command: 'codex' });
  fs.writeFileSync(path.join(dir, 'manager', 'accounts.json'), JSON.stringify(roster));
  const second = ['add', 'codex', '--id', 'second-codex', '--home', path.join(dir, 'codex2'), '--command', 'codex2'];
  const look = setup(...second);
  assert.ok(look.includes(RISK)); assert.match(look, /只自动用 main-codex[\s\S]*--agree/); assert.match(look, /\[会做\] 派活工具 agent_control：运行 codex mcp add/);
  assert.ok(!fs.existsSync(path.join(dir, 'codex2')), '预演不建目录');
  assert.equal(read('accounts.json').accounts.length, 2, '没加 --apply 不写');
  const added = setup(...second, '--apply');
  assert.ok(added.includes(RISK)); assert.match(added, /只自动用 main-codex.*agree codex --apply/);
  const account = read('accounts.json').accounts.find((a) => a.id === 'second-codex');
  assert.equal(path.resolve(account.env.CODEX_HOME), path.join(dir, 'codex2'));
  assert.deepEqual([account.command, account.access], ['codex2', access], '命令名照写，接入情况照同一家第一个账号');
  // 派活工具登记进新账号自己的目录；没有 Herdr，状态集成写明没补
  assert.match(added, /\[补上了\] 派活工具 agent_control/); assert.match(fs.readFileSync(path.join(dir, 'codex2', 'config.toml'), 'utf8'), /agent_control/);
  assert.match(added, /\[没补\] Herdr 状态集成：没找到 Herdr/);
  assert.throws(() => setup('add', 'codex', '--id', 'third-codex', '--home', path.join(dir, 'codex3'), '--command', 'CODEX2'), /codex2|CODEX2.*已经是 second-codex 的/);
  assert.throws(() => setup('add', 'codex', '--id', 'third-codex', '--home', path.join(dir, 'codex3'), '--command', 'C:/x.cmd'), /只写命令名/);
  assert.ok(!fs.existsSync(path.join(dir, 'manager', 'scheduler', 'switches.json')), '没同意不记');
  assert.ok(setup('agree', 'codex').includes(RISK));
  assert.ok(!fs.existsSync(path.join(dir, 'manager', 'scheduler', 'switches.json')), '只看说明不记');
  setup('agree', 'codex', '--apply');
  assert.match(read('scheduler/switches.json').multiAccount.codex, /^\d{4}-\d\d-\d\dT/);
  assert.match(setup('revoke', 'codex'), /只自动用 main-codex/);
  assert.deepEqual(read('scheduler/switches.json').multiAccount, {});
  const agy = setup('add', 'agy', '--id', 'second-agy', '--home', path.join(dir, 'agy2'), '--apply', '--agree');
  assert.match(agy, /已记下：同意/); assert.ok(read('scheduler/switches.json').multiAccount.agy);
  assert.match(read('accounts.json').accounts.at(-1).args[0], /^--gemini_dir=/);
  assert.throws(() => setup(...second, '--apply'), /账号已存在/);
  assert.throws(() => setup('agree', 'nobody'), /写明哪一家/);
});
