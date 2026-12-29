// 体检：只读；每一处不好都说清是什么、怎么办。全在临时用户目录里。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { npmClient } from './helpers/fake-ai.mjs';
import { packaged } from './helpers/packaged.mjs';

const look = (m, ...args) => { const r = m.run(m.target, 'doctor', '--json', ...args), out = JSON.parse(r.stdout); assert.equal(r.status, out.ok ? 0 : 1); return out; };
const bad = (out) => out.checks.filter((x) => x.state === 'bad');
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };

test('刚装好：只缺 Herdr 和 AI，别的都好；看过以后一个文件都没变', (t) => {
  const m = packaged(t), made = m.release();
  m.ok(made.dir, 'install');
  const files = () => fs.readdirSync(m.user, { recursive: true }).filter((name) => !name.includes('Microsoft')).sort() // PowerShell 自己的启动缓存不算
   .map((name) => { const s = fs.statSync(path.join(m.user, name)); return `${name} ${s.isFile() ? s.mtimeMs : ''}`; }).join('\n'), before = files();
  const out = look(m);
  assert.equal(files(), before);
  assert.deepEqual([out.version, out.commit, out.installed, out.installDir, out.dataDir], [made.version, made.commit, true, m.target, m.home]);
  assert.deepEqual(bad(out).map((x) => x.name), ['Herdr（网关、开窗、状态集成）', 'AI 命令行']);
  assert.ok(bad(out).every((x) => x.fix && x.id === 'needs'));
  assert.ok(!out.checks.some((x) => /Git Bash/.test(x.name))); // 没有 bash 启动脚本就不提
  const said = m.run(m.target, 'doctor');
  assert.match(said.stdout, /^有 2 处要处理[\s\S]*\[要处理\] Herdr.*怎么办：/);
  assert.match(m.run(made.dir, 'doctor', '--target', m.at('没装')).stdout, /没有装着的管家/);
});

test('调度没开、有派活工具在跑：查它是谁的要看任务库，看过旁边也不多出文件', async (t) => {
  const m = packaged(t), data = path.join(m.home, 'scheduler');
  m.commit({ 'scheduler/agent-control.mjs': "console.log('up'); setInterval(() => {}, 1000);\n" });
  m.ok(m.release().dir, 'install');
  fs.mkdirSync(data);
  const db = new DatabaseSync(path.join(data, 'scheduler.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE tasks(id TEXT, name TEXT); CREATE TABLE processes(task TEXT, pid INTEGER, started_at TEXT); CREATE TABLE runs(task TEXT, ended_at INTEGER, retry_at INTEGER)');
  db.close();
  await m.spawnFrom('scheduler/agent-control.mjs');
  assert.match(JSON.stringify(look(m)), /派活工具 1 个/);
  assert.deepEqual(fs.readdirSync(data), ['scheduler.sqlite']);
});

test('样样都不对的时候一样样指出来', (t) => {
  const m = packaged(t), made = m.release();
  for (const name of ['claude', 'kimi']) npmClient(m.bin, name);
  m.ok(made.dir, 'install');
  fs.appendFileSync(path.join(m.target, 'src', 'log.mjs'), '// 手改\n');
  const agents = path.join(m.user, '.agents');
  const saved = fs.readFileSync(m.pointer, 'utf8');
  write(m.pointer, '{');
  write(path.join(m.home, 'config.json'), { scheduler: { agents, herdr: 'C:/a/herdr.exe', speling: 1 } });
  write(path.join(m.home, 'window.json'), { agents: m.at('另一个'), herdr: 'C:/b/herdr.exe', typo: 1 });
  write(path.join(m.home, 'console.json'), { tolSource: 'x' });
  const elsewhere = m.at('别处', 'scheduler', 'agent-control.mjs');
  write(elsewhere, '');
  write(path.join(agents, 'agents-registry.json'), {
    schema: 1, clients: [{ id: 'kimi', label: 'Kimi', capabilities: { dispatch: true }, models: [], modelSource: 'kimi-config' }],
    accounts: [['a', '指到别处', 'k1'], ['b', '程序没了', 'k2'], ['c', '没登记', 'k3']].map(([id, label, home]) => ({ id, client: 'kimi', label, command: null, launcher: 'C:/x/kimi', home: m.at(home).replaceAll('\\', '/'),
      args: [], env: {}, route: 'direct', quotaSource: 'kimi', dispatch: 'auto', confirmRule: null, access: { rules: false, skills: false, hooks: false, mcp: [] } })) });
  const mcp = (home, script) => write(path.join(home, 'mcp.json'), { mcpServers: { agent_control: { command: 'node', args: [script] } } });
  mcp(m.at('k1'), elsewhere);
  mcp(m.at('k2'), 'X:/没了/agent-control.mjs');
  const roster = path.join(agents, 'agents-registry.json');
  const data = JSON.parse(fs.readFileSync(roster, 'utf8'));
  data.accounts.push({ id: 'demo-pi', client: 'pi', home: m.at('pi') });
  write(roster, data);
  const checked = look(m);
  assert.ok(!checked.checks.some((x) => x.name === '派活工具 · demo-pi'));
  assert.ok(checked.checks.some((x) => x.name === '派活工具 · 没登记'));
  data.accounts.pop();
  write(roster, data);
  const out = look(m), of = (name) => out.checks.find((x) => x.name === name) ?? assert.fail(`没有「${name}」：${out.checks.map((x) => x.name).join('、')}`);
  assert.match(of('文件').text, /src\/log\.mjs/);
  assert.match(of('文件').fix, /--repair/);
  assert.match(of('位置记录').text, /读不懂/);
  write(m.pointer, saved);
  assert.match(of('config.json').text, /speling/);
  assert.match(of('window.json').text, /typo/);
  assert.match(of('console.json').text, /tolSource/);
  assert.match(of('公共目录').fix, /删掉 window\.json 里的 agents/);
  assert.match(of('Herdr 程序').text, /C:\\a\\herdr\.exe.*C:\\b\\herdr\.exe|C:\/a.*C:\/b/);
  assert.match(of('账号名单').text, /窗口那边读.*agents-registry\.json.*调度和额度读.*accounts\.json/);
  assert.match(of('派活工具 · 指到别处').text, /指到另一份程序/);
  assert.match(of('派活工具 · 程序没了').text, /那个程序不在/);
  assert.equal(of('派活工具 · 没登记').state, 'note');
  assert.ok(bad(out).every((x) => x.fix), JSON.stringify(bad(out).filter((x) => !x.fix)));

  // 向导把名单位置写进 config.json 以后，两边就是同一份
  write(path.join(m.home, 'config.json'), { scheduler: { agents } });
  const wizard = m.node([path.join(m.target, 'bin', 'herdr-setup.mjs'), '--apply', '--skip', 'mcp,entry,integration,autostart']);
  assert.equal(wizard.status, 0, wizard.stdout + wizard.stderr);
  assert.match(look(m).checks.find((x) => x.name === '账号名单').text, /同一份/);
});

test('Pi 已在 PATH 且已登记时，registered 分组不报空值错误', (t) => {
  const m = packaged(t), made = m.release();
  npmClient(m.bin, 'pi');
  m.ok(made.dir, 'install');
  const agents = path.join(m.user, '.agents');
  write(path.join(agents, 'agents-registry.json'), {
    schema: 1,
    clients: [{ id: 'pi', label: 'Pi', capabilities: { dispatch: true }, models: [], modelSource: 'static' }],
    accounts: [{
      id: 'demo-pi', client: 'pi', label: 'Pi', command: 'pi',
      home: m.at('pi').replaceAll('\\', '/'),
      route: 'direct', quotaSource: 'pi-auth-check', dispatch: 'named',
    }],
  });
  const out = look(m);
  const broken = out.checks.filter((x) => x.id === 'registered' && x.state === 'bad');
  assert.deepEqual(broken, []);
  assert.ok(!out.checks.some((x) => x.name === '派活工具 · demo-pi'));
});

test('在跑的旧版报出来；页面和程序不是同一版、是手工放的，也报', async (t) => {
  const m = packaged(t);
  m.commit({ 'scheduler/agent-control.mjs': "console.log('up'); setInterval(() => {}, 1000);\n" });
  m.ok(m.release().dir, 'install');
  const tool = await m.spawnFrom('scheduler/agent-control.mjs');
  m.commit({ 'src/log.mjs': (s) => s + '// v2\n' });
  const made = m.release();
  m.ok(made.dir, 'install');
  // 假中控台：命令行只会 plugin list --json
  const answer = m.at('plugins.json'), cli = m.at('cli.mjs');
  write(cli, `import fs from 'node:fs'; if (process.argv.slice(2).join(' ') === 'plugin list --json') process.stdout.write(fs.readFileSync(${JSON.stringify(answer)}, 'utf8')); else process.exit(2);`);
  write(path.join(m.local, 'AgentConsole', 'location.json'), { version: '9', installDir: 'x', dataDir: 'x', pluginDir: m.at('plugins'), cli: [process.execPath, cli] });
  const page = (plugins) => { write(answer, { ok: true, plugins }); return look(m).checks.find((x) => x.id === 'page'); };
  assert.deepEqual(page([]).state, 'note');
  assert.match(page([{ id: 'herdwarden', version: '0.1.0.1', managed: true }]).text, /是 0\.1\.0\.1，程序是/);
  assert.match(page([{ id: 'herdwarden', version: '0.1.0', managed: false }]).text, /手工放进去的旧插件/);
  assert.equal(page([{ id: 'herdwarden', version: made.version, managed: true }]).state, 'ok');
  const stale = look(m).checks.find((x) => x.id === 'processes' && x.state === 'bad');
  assert.match(stale.name, new RegExp(`进程 ${tool.pid}：.*派活工具`));
  assert.match(stale.fix, /重连 agent_control/);
});
