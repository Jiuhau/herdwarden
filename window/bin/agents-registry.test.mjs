import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentsFile } from '../lib/settings.mjs';
import { REGISTRY_FILE, account, accountHome, accountsOf, addAccount, clientOf, defaultAccount, dispatchClients,
  effortLevels, loadRegistry, manualOnly, primaryAccount, problems, repairRegistry, sessionOwner, setDispatch, setSchedule, updateAccount } from './agents-registry.mjs';

const CLI = fileURLToPath(new URL('./agents-registry.mjs', import.meta.url));
const PY = agentsFile('bin/agents_registry.py');
const real = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
const SID = '11111111-2222-4333-8444-555555555555';

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = structuredClone(real);
  // 每个账号的目录都挪进临时目录，不碰真实会话。
  for (const item of data.accounts) {
    const home = path.join(dir, item.id).replace(/\\/g, '/');
    const key = data.clients.find((c) => c.id === item.client).capabilities.homeEnv;
    item.args = item.args.map((arg) => arg.startsWith('--gemini_dir=') ? '--gemini_dir=' + home : arg);
    item.home = home;
    if (key) item.env[key] = home;
  }
  const file = path.join(dir, 'agents-registry.json');
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  const put = (id, ...parts) => {
    const target = path.join(dir, id, ...parts);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{}\n');
    return target;
  };
  return { dir, data, file, put };
}
const transcript = (id) => ['antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'];
const cli = (file, ...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args, '--json'], { encoding: 'utf8', env: { ...process.env, AGENTS_REGISTRY_FILE: file } });
  return { status: r.status, body: r.stdout.trim() ? JSON.parse(r.stdout) : null };
};
const python = (file, client, id) => {
  const r = spawnSync('python', ['-B', '-c',
    "import json,runpy,sys; m=runpy.run_path(sys.argv[1]);\ntry: print(json.dumps(m['session_owner'](sys.argv[2],sys.argv[3])))\nexcept Exception as e: print(json.dumps({'error':type(e).__name__}))",
    PY, client, id], { encoding: 'utf8', env: { ...process.env, AGENTS_REGISTRY_FILE: file, PYTHONUTF8: '1' } });
  return JSON.parse(r.stdout);
};

test('正式登记通过校验，约定的账号和权限都在', () => {
  assert.deepEqual(problems(real), []);
  const fixture = structuredClone(real);
  for (const item of fixture.accounts.filter(a => a.client === 'claude')) {
    item.dispatch = 'off';
    delete item.schedule;
  }
  assert.equal(primaryAccount('claude', fixture), 'team-claude');
  assert.equal(defaultAccount('claude', fixture), null);
  const second = fixture.accounts.find(a => a.id === 'extra-claude');
  second.dispatch = 'named';
  assert.equal(manualOnly(second.id, fixture), true);
  second.dispatch = 'auto';
  assert.equal(defaultAccount('claude', fixture), second.id);
  assert.equal(primaryAccount('claude', fixture), 'team-claude');
  assert.equal(clientOf('team-agy'), 'agy');
  assert.equal(clientOf('不存在'), null);
  assert.deepEqual(dispatchClients(), ['claude', 'codex', 'agy', 'kimi']);
  assert.deepEqual(effortLevels(), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
});

test('校验拦下坏登记', () => {
  const bad = (edit) => { const d = structuredClone(real); edit(d); return problems(d).join('\n'); };
  assert.match(bad((d) => { d.schema = 2; }), /schema/);
  assert.match(bad((d) => { d.accounts[1].id = d.accounts[0].id; }), /重复/);
  assert.match(bad((d) => { d.accounts[0].client = 'nope'; }), /client 未登记/);
  assert.match(bad((d) => { d.accounts[0].dispatch = 'maybe'; }), /dispatch/);
  assert.match(bad((d) => { d.accounts[0].env.CLAUDE_CONFIG_DIR = 'X:/别处'; }), /必须和 home 一致/);
  assert.match(bad((d) => { d.accounts[1].home = d.accounts[0].home; }), /同一个 home/);
  assert.match(bad((d) => { d.accounts[0].dispatch = 'auto'; d.accounts[0].launcher = null; }), /launcher/);
  assert.match(bad((d) => { d.accounts[0].accessToken = 'x'; }), /凭证/);
  assert.match(bad((d) => { d.accounts[0].label = 'someone@example.com'; }), /邮箱/);
  assert.match(bad((d) => { d.accounts.at(-1).dispatch = 'auto'; }), /不支持派活/);
});

test('两个同家账号的会话各归各，Node、Python、命令行一致', (t) => {
  const { data, file, put } = sandbox(t);
  const other = SID.replace('1111', '2222');
  const a = put('main-agy', ...transcript(SID)), b = put('team-agy', ...transcript(other));
  const c = put('extra-claude', 'projects', 'D--x', SID + '.jsonl');
  const d = put('main-codex', 'sessions', '2026', '12', '16', `rollout-2026-12-16T10-00-00-${SID}.jsonl`);
  const e = put('main-kimi', 'sessions', 'wd', 'session_' + SID, 'agents', 'main', 'wire.jsonl');
  for (const [client, id, owner, hit] of [['agy', SID, 'main-agy', a], ['antigravity-cli', other, 'team-agy', b],
    ['claude', SID, 'extra-claude', c], ['codex', SID, 'main-codex', d], ['kimi', 'session_' + SID, 'main-kimi', e]]) {
    const found = sessionOwner(client, id, { registry: data });
    assert.equal(found.account, owner);
    assert.equal(path.resolve(found.file), path.resolve(hit));
    const viaCli = cli(file, 'session', client, id);
    assert.equal(viaCli.status, 0);
    assert.equal(viaCli.body.account, owner);
    const viaPython = python(file, client, id);
    assert.equal(viaPython.account, owner);
    assert.equal(path.resolve(viaPython.file), path.resolve(hit));
  }
});

test('agy 只有库文件时也能认出账号', (t) => {
  const { data, put } = sandbox(t);
  const db = put('team-agy', 'antigravity-cli', 'conversations', SID + '.db');
  assert.deepEqual([sessionOwner('agy', SID, { registry: data }).account, path.resolve(sessionOwner('agy', SID, { registry: data }).file)],
    ['team-agy', path.resolve(db)]);
});

test('同编号出现在两个账号里就报错，不猜', (t) => {
  const { data, file, put } = sandbox(t);
  put('main-agy', ...transcript(SID)); put('team-agy', ...transcript(SID));
  assert.throws(() => sessionOwner('agy', SID, { registry: data }), /main-agy、team-agy/);
  assert.equal(cli(file, 'session', 'agy', SID).status, 2);
  assert.deepEqual(python(file, 'agy', SID), { error: 'RegistryError' });
});

test('查不到账号返回空；越界编号和未知客户端不乱找', (t) => {
  const { data, file } = sandbox(t);
  assert.equal(sessionOwner('agy', SID, { registry: data }), null);
  assert.equal(sessionOwner('agy', '../../etc', { registry: data }), null);
  assert.throws(() => sessionOwner('nope', SID, { registry: data }), /不支持/);
  assert.deepEqual(cli(file, 'session', 'agy', SID), { status: 1, body: null });
  assert.equal(python(file, 'agy', SID), null);
});

test('改登记：先校验再写，坏改动不落盘，上一版留着', (t) => {
  const { dir, file } = sandbox(t);
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(cli(file, 'set-dispatch', 'team-agy', 'auto').body.account.dispatch, 'auto');
  assert.equal(fs.readFileSync(file + '.prev', 'utf8'), before);
  const now = fs.readFileSync(file, 'utf8');
  assert.equal(cli(file, 'set-dispatch', 'team-agy', 'sometimes').status, 2);
  assert.equal(cli(file, 'update', 'team-agy', '--data', '{"home":"相对目录"}').status, 2);
  assert.equal(cli(file, 'update', 'team-agy', '--data', '{坏').status, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), now);
  updateAccount('team-agy', { access: { mcp: ['cua_driver'] } }, file);
  const access = JSON.parse(fs.readFileSync(file, 'utf8')).accounts.find((a) => a.id === 'team-agy').access;
  assert.deepEqual(access, { rules: true, skills: true, hooks: true, mcp: ['cua_driver'] });
  addAccount({ id: 'third-agy', client: 'agy', label: '三号', command: 'agd3', launcher: 'X:/tools/agy/agy',
    home: path.join(dir, 'third'), route: 'clash', access: { rules: true, skills: true, hooks: true, mcp: [] } }, file);
  assert.throws(() => addAccount({ id: 'third-agy' }, file), /已存在/);
  assert.equal(setDispatch('third-agy', 'off', file).accounts.at(-1).dispatch, 'off');
  assert.equal(fs.existsSync(file + '.lock'), false);
});

const NOVA = { id: 'nova', label: 'Nova', capabilities: { dispatch: true, homeEnv: 'NOVA_HOME', herdrSource: 'herdr:nova', efforts: ['low'], extra: { deep: [1, null] } },
  models: [{ id: 'nova-1', efforts: [] }], modelSource: 'static', 说明: '不认识的字段也照存' };

test('加一家客户端：读回来和传入的逐字段相等；编号或别名已有、内容不对都不写；名下没账号才删得掉，删了就读不到', (t) => {
  const { file, dir } = sandbox(t), before = fs.readFileSync(file, 'utf8');
  const added = cli(file, 'add-client', '--data', JSON.stringify(NOVA));
  assert.equal(added.status, 0);
  assert.deepEqual(added.body, { ok: true, client: NOVA });
  const stored = () => JSON.parse(fs.readFileSync(file, 'utf8')).clients.find((c) => c.id === 'nova');
  assert.equal(JSON.stringify(stored()), JSON.stringify(NOVA));
  assert.deepEqual(cli(file, 'list').body.clients.find((c) => c.id === 'nova'), NOVA);
  assert.equal(fs.readFileSync(file + '.prev', 'utf8'), before);
  const now = fs.readFileSync(file, 'utf8');
  for (const [data, why] of [[NOVA, /已存在：nova/], [{ ...NOVA, id: 'antigravity-cli' }, /agy 的别名/], [{ ...NOVA, id: 'Bad Id' }, /id 无效/], [{ ...NOVA, id: 'other', models: [] }, /静态模型清单不能为空/], [[], /必须是 JSON 对象/]]) {
    const r = cli(file, 'add-client', '--data', JSON.stringify(data));
    assert.equal(r.status, 2); assert.equal(r.body.ok, false); assert.match(r.body.error, why);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), now);
  addAccount({ id: 'one-nova', client: 'nova', label: 'Nova', launcher: 'X:/nova.cmd', home: path.join(dir, 'nova'), env: { NOVA_HOME: path.join(dir, 'nova') }, route: 'direct',
    access: { rules: true, skills: true, hooks: true, mcp: [] } }, file);
  assert.match(cli(file, 'remove-client', 'nova').body.error, /名下还有账号，没删：one-nova/);
  assert.deepEqual(stored(), NOVA);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...data, accounts: data.accounts.filter((a) => a.id !== 'one-nova') }));
  assert.deepEqual(cli(file, 'remove-client', 'nova'), { status: 0, body: { ok: true, client: NOVA } });
  assert.equal(stored(), undefined);
  assert.equal(cli(file, 'list').body.clients.some((c) => c.id === 'nova'), false);
  assert.equal(JSON.parse(fs.readFileSync(file + '.last-good', 'utf8')).clients.some((c) => c.id === 'nova'), false);
  assert.match(cli(file, 'remove-client', 'nova').body.error, /没有这个客户端/);
  assert.equal(fs.existsSync(file + '.lock'), false);
});

test('探测有没有 add-client：不给标准输入就报错，什么都不写，也不说成是命令写错了', (t) => {
  const { file, dir } = sandbox(t), files = () => fs.readdirSync(dir).map((name) => [name, fs.statSync(path.join(dir, name)).mtimeMs]);
  const before = files();
  const probe = (command) => spawnSync(process.execPath, [CLI, command, '--data', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, AGENTS_REGISTRY_FILE: file } });
  const r = probe('add-client');
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stdout + r.stderr, /用法|usage/i);
  assert.match(probe('no-such-command').stderr, /用法/); // 真没有的命令是这个样子
  assert.deepEqual(files(), before);
});

test('主文件写坏：读取方继续用上一份好的，validate 退回并留下坏的', (t) => {
  const { dir, file, put } = sandbox(t);
  put('team-agy', ...transcript(SID));
  assert.equal(repairRegistry(file).ok, true);
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, good.slice(0, 300));
  const loaded = loadRegistry(file);
  assert.equal(loaded.degraded, true);
  assert.equal(loaded.data.accounts.length, real.accounts.length);
  assert.equal(python(file, 'agy', SID).account, 'team-agy');
  const result = cli(file, 'validate');
  assert.equal(result.status, 1);
  assert.equal(result.body.restored, true);
  assert.equal(fs.readFileSync(file, 'utf8'), good);
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.broken-')).length, 1);
  assert.equal(cli(file, 'validate').status, 0);
});

test('没有可退回的版本时明说不可用', (t) => {
  const { file } = sandbox(t);
  fs.writeFileSync(file, '[]');
  assert.throws(() => loadRegistry(file), /总登记不可用/);
  assert.equal(repairRegistry(file).ok, false);
  assert.equal(cli(file, 'list').status, 2);
});

test('测试 home 只替换用户目录下的账号', () => {
  const home = path.join(os.tmpdir(), 'fake-home');
  assert.equal(accountHome('main-agy', { home }), path.join(home, '.gemini'));
  assert.equal(accountHome('team-agy', { home }), path.normalize(account('team-agy').home));
  assert.equal(accountsOf('agy').length, 2);
});

test('自定义时间：写入、说明、换回固定档就清掉，坏规则不写', (t) => {
  const { file } = sandbox(t), rules = [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00', mode: 'off' }];
  const done = cli(file, 'set-schedule', 'extra-claude', '--data', JSON.stringify({ rules, otherwise: 'auto' }));
  assert.equal(done.body.text, '周一到周五 09:00–18:00 停用；其他时间自动');
  assert.equal(account('extra-claude', loadRegistry(file).data).schedule.text, done.body.text);
  assert.throws(() => setSchedule('extra-claude', { rules: [{ mode: 'off' }], otherwise: 'auto' }, file), /没写时间/);
  assert.throws(() => updateAccount('extra-claude', { schedule: { rules, otherwise: 'named', text: '随便写的' } }, file), /对不上/);
  assert.equal(setDispatch('extra-claude', 'auto', file).accounts.find((a) => a.id === 'extra-claude').schedule, undefined);
  setDispatch('team-agy', 'off', file);
  assert.equal(setSchedule('team-agy', { rules, otherwise: 'off' }, file).accounts.find((a) => a.id === 'team-agy').dispatch, 'named');
});
