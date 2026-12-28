// 从安装包装、升级、退回、核对。全在临时用户目录里，包是从仓库拷贝现打的。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { packaged } from './helpers/packaged.mjs';

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('从包里装：不用 git，源码和包删了也能核对、退回；位置记录写在固定位置', (t) => {
  const m = packaged(t), first = m.release();
  assert.match(m.ok(first.dir, 'install'), new RegExp(`已安装：${first.version.replaceAll('.', '\\.')}（[0-9a-f]{7}）`));
  assert.deepEqual(fs.readdirSync(m.target).sort(), ['LICENSE', 'README.en.md', 'README.md', 'bin', 'console-plugin', 'docs', 'install.json', 'install.md', 'launcher', 'local.json', 'package.json', 'plugin.json', 'quota', 'scheduler', 'scripts', 'shim', 'src', 'window']
    .filter((name) => name !== 'LICENSE' || fs.existsSync(path.join(m.repo, 'LICENSE'))));
  assert.ok(!fs.existsSync(path.join(m.target, 'console-plugin', 'ui')) && !fs.existsSync(path.join(m.target, 'quota', 'test')));
  assert.ok(fs.existsSync(path.join(m.target, 'scheduler', 'test', 'env.mjs'))); // check-paseo 要用
  assert.match(fs.readFileSync(path.join(m.target, 'launcher', 'herdr-env.cmd'), 'latin1'), /\r\n/);
  assert.equal(read(path.join(m.target, 'local.json')).home, m.home);
  const slash = (file) => file.replaceAll('\\', '/');
  assert.deepEqual(read(m.pointer), { version: first.version, install: slash(m.target), home: slash(m.home) });
  assert.ok(!fs.existsSync(path.join(m.user, '.agents'))); // 公共目录不存在就不建
  assert.match(m.ok(first.dir, 'install'), /已经是这一版/);

  m.commit({ 'src/log.mjs': (s) => s + '// v2\n', 'src/added.mjs': '' });
  const second = m.release();
  assert.ok(Number(second.version.split('.').at(-1)) > Number(first.version.split('.').at(-1)));
  m.ok(second.dir, 'install');
  assert.equal(read(m.pointer).version, second.version);
  fs.rmSync(m.repo, { recursive: true, force: true });
  fs.rmSync(m.at('unpacked'), { recursive: true, force: true });

  const log = path.join(m.target, 'src', 'log.mjs');
  assert.match(m.ok(m.target, 'install', '--check'), new RegExp(`核对一致：${second.version}.*上一版：${first.version}`));
  m.ok(m.target, 'install', '--rollback');
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /v2/);
  assert.ok(!fs.existsSync(path.join(m.target, 'src', 'added.mjs')));
  assert.equal(read(m.pointer).version, first.version);
  m.ok(m.target, 'install', '--rollback');
  assert.match(fs.readFileSync(log, 'utf8'), /v2/);
  const again = m.run(m.target, 'install'); // 安装目录不是包
  assert.equal(again.status, 1);
  assert.match(again.stderr, /不是安装包/);
});

test('装出来的能单独用：额度命令、放行通道', (t) => {
  const m = packaged(t);
  m.ok(m.release().dir, 'install');
  const quota = m.node([path.join(m.target, 'quota', 'ai-pool.mjs'), 'quota', '--json']);
  assert.equal(quota.status, 0, quota.stderr);
  assert.deepEqual(JSON.parse(quota.stdout), []);
  const real = m.node([path.join(m.target, 'bin', 'herdr-env.mjs'), '--real'], { HERDR_SOCKET_PATH: 'X:\\a.sock', HERDR_BIN_PATH: process.execPath });
  assert.deepEqual(JSON.parse(real.stdout), { bin: process.execPath, socket: 'X:\\a.sock' });
});

test('包里少了、改了文件就不装；装着的坏了，核对报错，--repair 照包里的重写', (t) => {
  const m = packaged(t), { dir } = m.release();
  fs.appendFileSync(path.join(dir, 'src', 'log.mjs'), '// 被改过\n');
  const bad = m.run(dir, 'install');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /src\/log\.mjs/);
  assert.ok(!fs.existsSync(m.target));

  const good = m.release();
  m.ok(good.dir, 'install');
  const file = path.join(m.target, 'src', 'log.mjs'), want = fs.readFileSync(file, 'utf8');
  fs.appendFileSync(file, '// 手改\n');
  const check = m.run(m.target, 'install', '--check');
  assert.equal(check.status, 1);
  assert.match(check.stderr, /src\/log\.mjs/);
  const refused = m.run(good.dir, 'install');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--repair/);
  m.ok(good.dir, 'install', '--repair');
  assert.equal(fs.readFileSync(file, 'utf8'), want);
  assert.ok(!fs.existsSync(path.join(m.target, 'previous')));
  assert.match(m.run(m.target, 'install', '--rollback').stderr, /没有上一版可退/);
});

test('不指定位置时沿用上次装的；本机写的 local.json 和开关都不动', (t) => {
  const m = packaged(t), first = m.release(), target = m.at('别处', 'app'), home = m.at('别处', 'data');
  m.ok(first.dir, 'install', '--target', target, '--home', home);
  assert.match(m.ok(first.dir, 'install'), /已经是这一版/);
  assert.ok(!fs.existsSync(m.target));
  assert.equal(read(path.join(target, 'local.json')).home, home);
  const flip = (...args) => m.node([path.join(target, 'bin', 'herdr-switch.mjs'), ...args]);
  assert.match(flip().stdout, /kimi：关/);
  assert.match(flip('kimi', 'on').stdout, /kimi：开/);
  fs.writeFileSync(path.join(target, 'local.json'), JSON.stringify({ home, note: '手写的' }));
  m.commit({ 'src/log.mjs': (s) => s + '// v2\n' });
  m.ok(m.release().dir, 'install');
  m.ok(target, 'install', '--rollback');
  assert.deepEqual(read(m.pointer).clients, { kimi: true });
  assert.equal(read(path.join(target, 'local.json')).note, '手写的');
  assert.match(flip('kimi', 'off').stdout, /kimi：关/);
  for (const args of [['dsh', 'on'], ['kimi'], ['kimi', 'yes']]) assert.equal(flip(...args).status, 1);
  for (const broken of ['{"install":', 'null', '[]']) {
    fs.writeFileSync(m.pointer, broken);
    assert.match(flip().stdout, /没装[\s\S]*kimi：关/);
    assert.equal(flip('kimi', 'on').status, 1);
    assert.equal(fs.readFileSync(m.pointer, 'utf8'), broken);
  }
});

test('底座从安装目录跑着：要换它核对的文件就拒绝，别的照装；停了就能装', async (t) => {
  const m = packaged(t);
  m.commit({ 'scheduler/runtime.mjs': "console.log('up'); setInterval(() => {}, 1000);\n" });
  m.ok(m.release().dir, 'install');
  const runtime = await m.spawnFrom('scheduler/runtime.mjs');
  const file = path.join(m.target, 'scheduler', 'lib', 'host.mjs'), before = fs.readFileSync(file, 'utf8');
  m.commit({ 'scheduler/lib/notify.mjs': (s) => s + '// 不在核对范围\n' });
  assert.match(m.ok(m.release().dir, 'install'), /已安装/);
  m.commit({ 'scheduler/lib/host.mjs': (s) => s + '// v2\n' });
  const { dir } = m.release(), refused = m.run(dir, 'install');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`进程 ${runtime.pid}.*scheduler/lib/host\\.mjs，.*\\n怎么办：.*shutdown`));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const gone = new Promise((done) => runtime.once('exit', done));
  runtime.kill();
  await gone;
  m.ok(dir, 'install');
  assert.match(fs.readFileSync(file, 'utf8'), /v2/);
});

test('装完报出还在跑旧版的：窗口里的派活工具、调度、页面接口，每条带怎么换；新起的不报', async (t) => {
  const m = packaged(t);
  const idle = "console.log('up'); setInterval(() => {}, 1000);\n";
  m.commit({ 'scheduler/agent-control.mjs': idle, 'scheduler/cli.mjs': idle, 'console-plugin/app/server.mjs': idle });
  assert.doesNotMatch(m.ok(m.release().dir, 'install'), /还在跑旧版/);
  const tool = await m.spawnFrom('scheduler/agent-control.mjs'), serve = await m.spawnFrom('scheduler/cli.mjs', ['serve']), page = await m.spawnFrom('console-plugin/app/server.mjs', ['serve']);
  m.commit({ 'src/log.mjs': (s) => s + '// v2\n' });
  const { dir } = m.release(), said = m.ok(dir, 'install');
  assert.match(said, new RegExp(`下一步：进程 ${tool.pid}：.*派活工具还是旧版。在这个窗口里重连 agent_control`));
  assert.match(said, new RegExp(`下一步：进程 ${serve.pid}：后台调度还是旧版。.*restart --plan`));
  assert.match(said, new RegExp(`下一步：进程 ${page.pid}：中控台页面接口还是旧版`));
  assert.match(m.ok(dir, 'install'), new RegExp(`进程 ${tool.pid}`)); // 同一版再装也照样报，直到换掉
  const gone = new Promise((done) => tool.once('exit', done));
  tool.kill();
  await gone;
  const fresh = await m.spawnFrom('scheduler/agent-control.mjs'), after = m.ok(dir, 'install');
  assert.doesNotMatch(after, new RegExp(`进程 (?:${fresh.pid}|${tool.pid})：`));
  assert.match(m.ok(m.target, 'install', '--rollback'), new RegExp(`进程 ${fresh.pid}：`)); // 退回后，刚才的新版也成了旧的
});

test('Node 太旧时给一句装法，不抛英文堆栈', (t) => {
  const m = packaged(t), { dir } = m.release();
  const fake = m.at('old.mjs');
  fs.writeFileSync(fake, "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '22.1.0' } });\n");
  for (const name of ['install', 'uninstall', 'doctor']) {
    const r = spawnSync(process.execPath, ['--import', new URL(`file:///${fake.replaceAll('\\', '/')}`).href, path.join(dir, 'scripts', `${name}.mjs`)], { encoding: 'utf8', windowsHide: true, env: m.env });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^Herdwarden 要 Node\.js 24\.2 以上，这个是 22\.1\.0。装法：winget install OpenJS\.NodeJS\s*$/);
  }
});

const versions = (m) => [m.target, path.join(m.target, 'previous')].map((dir) => read(path.join(dir, 'install.json')).version);
const strays = (dir) => fs.readdirSync(dir, { recursive: true }).filter((x) => /\.tmp$|^previous\.new/.test(x));

test('有文件被占着：升级、退回都没做成，原来那版和能退的那版都还在，不留半截文件，说清是哪个文件', async (t) => {
  const m = packaged(t), log = path.join(m.target, 'src', 'log.mjs');
  const releases = ['1', '2', '3'].map((n) => { m.commit({ 'src/log.mjs': (s) => s + `// v${n}\n`, [`src/only${n}.mjs`]: '' }); return m.release(); });
  m.ok(releases[0].dir, 'install'); m.ok(releases[1].dir, 'install');
  const before = versions(m);
  // 编辑器打开文件就是这样：别人能读，不能换
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$f=[IO.File]::Open($env:HM_FILE,'Open','Read','Read');'up';[void][Console]::In.ReadLine();$f.Dispose()"], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, env: { ...process.env, HM_FILE: log } });
  const closed = new Promise((done) => holder.once('exit', done));
  m.cleanup(async () => { holder.stdin.end('\n'); await closed; });
  await new Promise((done) => holder.stdout.once('data', done));
  for (const refused of [m.run(releases[2].dir, 'install'), m.run(m.target, 'install', '--rollback')]) {
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /没装成，已恢复原来那版：.*log\.mjs 动不了，有程序正占着它.*\n怎么办：关掉占着它的程序/);
    assert.doesNotMatch(refused.stderr, /EPERM|operation/);
    assert.deepEqual(versions(m), before);
    assert.deepEqual(strays(m.target), []);
    m.ok(m.target, 'install', '--check');
  }
  holder.stdin.write('\n');
  await closed;
  m.ok(releases[2].dir, 'install');
  assert.deepEqual(versions(m), [releases[2].version, releases[1].version]);
  assert.deepEqual(strays(m.target), []);
});

test('换到一半断了电：不能直接退回，说清先补齐；补齐后，断电前那版接着能退', (t) => {
  const m = packaged(t), next = () => { m.commit({ 'src/log.mjs': (s) => s + '// 新\n' }); return m.release(); }, [one, two, three] = [next(), next(), next()];
  m.ok(one.dir, 'install'); m.ok(two.dir, 'install');
  // 断在这时：换下来的那版已经放在旁边，新文件只换了一个
  fs.cpSync(m.target, m.at('旁边'), { recursive: true, filter: (from) => !/[\\/](?:previous|local\.json)$/.test(from) });
  fs.renameSync(m.at('旁边'), path.join(m.target, 'previous.new'));
  fs.copyFileSync(path.join(three.dir, 'src', 'log.mjs'), path.join(m.target, 'src', 'log.mjs'));
  for (const [refused, want] of [[m.run(m.target, 'install', '--rollback'), /不能直接退回[\s\S]*断电[\s\S]*怎么办：先.*--repair，补齐以后再退/], [m.run(three.dir, 'install'), /断电[\s\S]*怎么办：.*--repair/]]) {
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, want);
  }
  m.ok(three.dir, 'install', '--repair');
  assert.deepEqual(versions(m), [three.version, two.version]);
  assert.deepEqual(strays(m.target), []);
  assert.match(m.ok(m.target, 'install', '--rollback'), /已退回/);
  assert.deepEqual(versions(m), [two.version, three.version]);
});

test('退回到还没带页面的老版：停掉在跑的新页面，说清怎么把手工放的旧页面放回去；中控台再启动时也这么说', async (t) => {
  const m = packaged(t), page = 'console-plugin/app/server.mjs', source = fs.readFileSync(path.join(m.repo, page), 'utf8');
  m.git('rm', '-q', page); m.git('commit', '-qm', '没有页面');
  m.ok(m.release().dir, 'install');
  m.commit({ [page]: source });
  const { dir } = m.release();
  m.ok(dir, 'install');
  m.ports();
  const entry = (action) => m.node([path.join(dir, 'console-plugin', 'entry.mjs'), action]);
  assert.equal(entry('start').status, 0);
  const running = read(path.join(m.home, 'console', 'running.json'));
  const backup = (name) => { const at = path.join(m.home, 'console', 'backups', name, 'plugin', 'herdwarden'); fs.mkdirSync(at, { recursive: true }); for (const x of ['install.mjs', 'manager.json']) fs.writeFileSync(path.join(at, x), '{}'); return path.join(at, 'install.mjs'); };
  backup('20261224-1-install');
  const latest = backup('20261225-1-remove');
  fs.mkdirSync(path.join(m.home, 'console', 'backups', '20261226-1-install')); // 头一次装，没有旧页面可留
  const said = m.ok(m.target, 'install', '--rollback'), steps = said.split('\n').filter((x) => x.startsWith('下一步：'));
  assert.match(said, /停掉了中控台页面接口/);
  assert.throws(() => process.kill(running.pid, 0));
  assert.match(steps[0], /要换回旧的。先移掉新页面/);
  assert.ok(steps[1].includes(`node "${latest}" install --apply`), steps[1]);
  const start = entry('start');
  assert.equal(start.status, 1);
  assert.ok(start.stderr.includes('这一版没带页面') && start.stderr.includes(latest));
  fs.rmSync(path.join(m.home, 'console', 'backups'), { recursive: true });
  assert.match(entry('start').stderr, /没有旧页面的备份/);
  assert.match(entry('uninstall').stdout, /还留着：.*uninstall\.mjs/);
});
