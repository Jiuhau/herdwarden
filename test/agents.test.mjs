// 各家 AI 的差异只写在 src/agents 的适配器里。别处写死「是哪家」的，都在下面这份名单里，带数目和理由；多一处就失败。
// 扫得到：引号里的名字、拿名字当键的表、{ codex, kimi } 简写、x.codex 按属性取、正则里的 ^codex 和 codex|kimi。
// 扫不到，要靠人看：拼出来的名字（'cod' + 'ex'）；只写一截的前缀（startsWith('cod')）；连着别的字的（'codex.exe'、/codex\.cmd/）；
// 大小写不同的（'Codex'）；只认某一家特有的字段、路径或画面，不写名字的；.cmd、.ps1、.sh、.cs、.py 这些不是 JS 的文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkAgent, missingParts } from '../src/agents/check.mjs';
import { adapterPrograms } from '../src/write-guard.mjs';
import { agentList, agentOf, agentsWith, cleanEnv, labelOf, unsupported } from '../src/agents/index.mjs';

const REPO = path.join(import.meta.dirname, '..');
const ALLOWED = {
  // 某一家自己的程序，只有它的适配器或那一家的流程会用到
  'window/bin/codex-native-handoff.mjs': [11, 'Codex 共享服务的核验和投递'],
  'window/bin/codex-native-title.mjs': [2, 'Codex 改名'],
  'window/bin/claude-accounts.mjs': [2, 'Claude 的几个配置目录'],
  'window/skills/handoff/scripts/agy_model.mjs': [3, 'Antigravity 的型号写法'],
  'window/skills/handoff/scripts/agy-handoff.mjs': [1, 'Antigravity 续窗的首句投递'],
  'scheduler/lib/kimi-effort.cjs': [1, 'Kimi 配置里的供应商类型'],
  'quota/lib/codex.mjs': [2, 'Codex 额度接口里的字段值'],
  'quota/lib/sources/agy.mjs': [1, '额度来源本身就是一家一份'],
  'quota/lib/sources/claude.mjs': [4, '同上'],
  'quota/lib/sources/claude-vm.mjs': [1, 'Claude 走专线时的端口'],
  'quota/lib/sources/codex.mjs': [2, '额度来源本身就是一家一份'],
  'quota/lib/sources/kimi.mjs': [2, '同上'],
  // 改不得或不能改写法
  'scheduler/lib/engine.mjs': [1, '底座指纹名单里的文件，一改全部账号停派'],
  'window/bin/agents-registry.mjs': [2, '公共目录里的脚本在用的两个导出（Antigravity 的数据和缓存目录）'],
  'window/bin/dispatch-readiness.mjs': [2, '参数缺省值：没重连的旧窗口不传是哪家'],
  // 说的不是「走哪家的分支」
  'src/write-guard.mjs': [2, '测试总闸：测试里不许起的真程序名。写死的几家兜底，新的一家从适配器和总登记里取'],
  'scheduler/lib/adapters.mjs': [3, 'Paseo 自带的供应商名单'],
  'window/lib/settings.mjs': [1, 'npm 包的路径'],
  'scheduler/install-paseo.mjs': [1, '装底座时要去掉的自带程序文件名'],
  'scripts/isolated-lab.mjs': [1, '实测脚本，只用 Claude 跑'],
  'scripts/window-lab.mjs': [8, '同上'],
  'window/lib/patrol-compare.mjs': [6, '对的是 Antigravity 那个计划任务的日志'],
};
// 整行的注释不算
const names = agentList.map((a) => a.id).join('|');
const NAMED = new RegExp(`(['"\`])(?:${names})\\1|(?<![\\w.$-])(?:${names})\\s*:(?!:)`
  + `|(?<=[{,[]\\s*)(?:${names})(?=\\s*[,}\\]])|(?<=[\\w)\\]]\\??\\.)(?:${names})\\b|(?<=\\^)(?:${names})\\b|\\b(?:${names})\\|(?:${names})\\b`, 'g');
const count = (text) => text.split('\n').filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line)).join('\n').match(NAMED)?.length ?? 0;
function sources(dir) {
  return fs.readdirSync(path.join(REPO, dir), { withFileTypes: true }).flatMap((e) => {
    const at = path.posix.join(dir, e.name);
    if (e.isDirectory()) return ['test', 'node_modules'].includes(e.name) || at === 'src/agents' ? [] : sources(at);
    return /\.[mc]js$/.test(e.name) && !/\.(?:test|fixture)\./.test(e.name) ? [at] : [];
  });
}

test('适配器以外不新写「是哪家」的分支', () => {
  const found = Object.fromEntries(['scheduler', 'src', 'bin', 'quota', 'window', 'launcher', 'scripts'].flatMap(sources)
    .map((file) => [file, count(fs.readFileSync(path.join(REPO, file), 'utf8'))]).filter(([, n]) => n));
  const allowed = Object.fromEntries(Object.entries(ALLOWED).map(([file, [n]]) => [file, n]));
  assert.deepEqual(found, allowed, '多出来的写进 src/agents 里那一家的适配器，别处问它有没有这项能力；少了就把名单里的数改小');
  // 这几种写法都要扫得到
  for (const line of ["if (client === 'claude') {", 'if (client !== "kimi")', 'const T = { codex: 1 }', "['agy', 'x'].includes(c)",
    'const READERS = {kimi, other};', 'run(options.codex)', 'lines?.claude', '/^kimi\\b/', '/(?:claude|codex)/']) assert.equal(count(line), 1, line);
  for (const line of ['// 注释里的 claude', "path.join(home, '.claude')", "import x from './codex.mjs';", 'claudeSessionRoots()']) assert.equal(count(line), 0, line);
});

test('忙时有插话能力就得能识别草稿和本条排队证据', () => {
  for (const [id, keys] of Object.entries({claude:['ctrl+x','ctrl+s'],agy:['ctrl+enter'],kimi:['ctrl+s'],codex:undefined})) {
    const own = agentOf(id).window;
    assert.deepEqual(own.pushKeys, keys);
    assert.equal(Boolean(own.busySteers), id === 'codex');
    assert.equal(typeof own.composer.whileBusy, 'function');
    assert.ok(own.queueLogged || own.waitingFor);
  }
  for (const prop of ['busySteers', 'pushKeys']) assert.equal(missingParts({id:'x',label:'x',window:{[prop]:true}}).length,2);
});

test('Kimi 保留排队颜色，按末行实际容量或占用率判断上下文上限', () => {
  const { composer, nearLimit } = agentOf('kimi').window;
  assert.equal(composer.ansi, true);
  for (const footer of ['context: 85% (850k/1M)', ' K3 · ctx 85%', 'context: 85.0%']) {
    assert.equal(nearLimit(footer, 850_000, 150_000), true, footer);
    assert.equal(nearLimit(footer, 850_000, 149_999), false, footer);
  }
  assert.equal(nearLimit('context: 85% (850k/1M)', 849_999, 150_000), false);
  assert.equal(nearLimit('context: 85% (218k/256k)', 218_000, 38_000), true);
  assert.equal(nearLimit('context: 99% (990k/1M)\n│ > │\n╰──╯\nK3 · ctx 3%', 850_000, 150_000), false);
  assert.equal(nearLimit('│ > │\ncontext: 99% (990k/1M)', 990_000, 10_000), false);
});

test('没登记的、没写的能力都答得出「还不支持」，不套用别家的', () => {
  assert.deepEqual(agentOf('nobody'), {});
  assert.equal(unsupported('nobody', '自动交接'), 'nobody 这家还不支持自动交接');
  assert.equal(unsupported('dsh', '开独立窗口'), 'DSH 这家还不支持开独立窗口');
  assert.equal(labelOf('claude'), 'Claude');
  // 现有四家后台和窗口能力都写全了，少一项就会被当成不支持。新接的一家写了几项算几项，不在这里登记
  for (const id of ['claude', 'codex', 'agy', 'kimi']) {
    const { background, window } = agentOf(id);
    assert.ok(background && window.open && window.naming && window.composer && window.handoff && (window.interruptHint || window.tui), id);
  }
  assert.ok(Object.values(cleanEnv()).every((value) => value === '') && 'CLAUDE_CODE_SESSION_ID' in cleanEnv() && 'CODEX_THREAD_ID' in cleanEnv());
});

test('每一家照自己写明的能力核对：写了的不会被说成不支持，没写的真去用时统一回「这家还不支持」', async () => {
  process.env.AGENTS_REGISTRY_FILE = path.join(REPO, 'window', 'test', 'registry.json'); // 虚构的名单
  const [{ interrupt }, { carryTrust }, { startNamedWindow }] = await Promise.all(['bin/interrupt.mjs', 'lib/folder-trust.mjs', 'bin/window-naming.mjs'].map((file) => import('../window/' + file)));
  const said = async (act) => { try { return await act(); } catch (e) { return e.message; } };
  const stop = Error('走到真要动手的一步');
  // [能力写在哪, 说法, 真去用一次：返回它说的话]
  const uses = [
    [(a) => a.window?.interruptHint || a.window?.tui, '按停', async (id) => (await interrupt({ client: id, paneId: 'w1:p1' }, { readAgent: () => ({ agent: id, pane_id: 'w1:p1', agent_status: 'working' }),
      readScreen: () => 'esc to interrupt', sendKeys: () => assert.fail('不能按键') })).reason],
    [(a) => a.trust, '目录信任', (id) => carryTrust({ kind: id, accountId: 'nobody', dir: os.tmpdir(), write: false, projects: null }).reason],
    [(a) => a.window?.naming, '开窗起名', (id) => said(() => startNamedWindow({ name: '新窗口', kind: id, anchor: {}, herdr: () => { throw stop; }, start: () => assert.fail('不能起客户端') }))],
  ];
  for (const agent of agentList) for (const [has, what, use] of uses) {
    const answer = String(await use(agent.id));
    if (has(agent)) assert.doesNotMatch(answer, /还不支持/, `${agent.id} ${what}`);
    else assert.equal(answer, `${agent.label} 这家还不支持${what}`);
  }
});

test('流程里不直接引某一家的适配文件，都走 index.mjs', () => {
  const own = new RegExp(`agents/(?:${names})(?:-[a-z]+)?\\.mjs`);
  assert.deepEqual(['scheduler', 'src', 'bin', 'quota', 'window', 'launcher', 'scripts'].flatMap(sources).filter((file) => own.test(fs.readFileSync(path.join(REPO, file), 'utf8'))), []);
  assert.match("from '../src/agents/kimi-screen.mjs'", own);
});

test('测试总闸认得出每一家的程序：它读的是适配器源文件，写法要认得', () => {
  const { ids, exes } = adapterPrograms();
  assert.deepEqual(ids.sort(), agentList.map((a) => a.id).sort(), "适配器里照现有的写成 id: '编号', label: …");
  assert.deepEqual(exes.map(String).sort(), agentList.map((a) => a.window?.process?.exe).filter(Boolean).map(String).sort(), '程序名直接写成 exe: /…/');
});

test('加一家只支持派活的，这份测试照样过、总闸也认得它的程序；拿掉一家，按键那段照样载得起来', { skip: process.env.AGENTS_TEST_COPY && '副本里不再套一层' }, (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agents-copy-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  for (const part of ['scheduler', 'src', 'bin', 'quota', 'window', 'launcher', 'scripts', 'test/agents.test.mjs', 'package.json'])
    fs.cpSync(path.join(REPO, part), path.join(root, part), { recursive: true, filter: (file) => !/[\\/](?:node_modules|\.sandbox)(?:[\\/]|$)/.test(file.slice(REPO.length)) });
  const index = path.join(root, 'src/agents/index.mjs'), edit = (...pairs) => fs.writeFileSync(index, pairs.reduce((text, [from, to]) => { assert.ok(text.includes(from), from); return text.replace(from, to); }, fs.readFileSync(index, 'utf8')));
  const run = (...args) => spawnSync(process.execPath, ['--no-warnings', '--import', './src/write-guard.mjs', ...args], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, HERDWARDEN_WRITE_GUARD: '1', AGENTS_TEST_COPY: '1', AGENTS_REGISTRY_FILE: path.join(root, 'window/test/registry.json') } });
  fs.writeFileSync(path.join(root, 'src/agents/wren.mjs'), `export default { id: 'wren', label: 'Wren',
  background: { base: 'acp', entry: 'cmd', args: ['acp'], tiers: { now: 'restart' }, takeover: () => [], notes: [] } };\n`);
  edit(["import kimi from './kimi.mjs';", "import kimi from './kimi.mjs';\nimport wren from './wren.mjs';"], ['kimi, dsh]', 'kimi, dsh, wren]']);
  const again = run('--test', 'test/agents.test.mjs');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  const asks = (file) => run('--input-type=module', '-e', `import { realProgram } from './src/write-guard.mjs'; console.log(realProgram(${JSON.stringify(file)}, [], {}, {}, []))`).stdout.trim();
  assert.deepEqual(['X:/real/wren.exe', 'X:/real/claude.exe', 'X:/real/other.exe'].map(asks), ['X:/real/wren.exe', 'X:/real/claude.exe', 'null']);
  edit(["import kimi from './kimi.mjs';\n", ''], ['kimi, dsh, wren]', 'dsh, wren]']);
  for (const name of ['kimi', 'kimi-screen', 'kimi-window']) fs.rmSync(path.join(root, 'src/agents', name + '.mjs'));
  const without = run('--input-type=module', '-e', "const { interruptKimiPane } = await import('./window/skills/handoff/scripts/kimi-tui.mjs'); console.log((await interruptKimiPane({ pane: 'w1:p1', readAgent: () => ({ agent: 'kimi', agent_status: 'working' }) })).reason)");
  assert.equal(without.stdout.trim(), 'not-kimi', without.stderr);
});

test('适配器只写一半：加载时说清缺哪项；不写和写成空对象都行', () => {
  const nova = (rest) => ({ id: 'nova', label: 'Nova', ...rest });
  for (const ok of [nova(), nova({ window: {} }), ...agentList]) assert.deepEqual(missingParts(ok), [], ok.id);
  assert.throws(() => checkAgent({ label: 'Nova' }), /有一家的适配器没写 id/);
  assert.throws(() => checkAgent(nova({ window: { open: {}, naming: { read() {}, apply() {} } } })),
    { message: 'src/agents：Nova 的适配器没写全，写了 window.open 就要写 window.args 或 window.prepare；写了 window.open 就要写 window.process；写了 window.open 就要写 window.startup' });
  // 关窗认进程、读屏那几项：写了一半说得出缺哪项
  assert.deepEqual(missingParts(nova({ window: { process: {} } })), ['写了 window.process 就要写 window.process.exe']);
  assert.deepEqual(missingParts(nova({ window: { queueLogged: true } })), ['写了 window.queueLogged 就要写 window.composer.whileBusy', '写了 window.queueLogged 就要写 window.composer.queuedHint']);
  // 要登记改名待办，就得知道会话编号放在哪
  assert.deepEqual(missingParts(nova({ window: { naming: { read() {}, queued: true, pendingFile() {} } } })), ['写了 window.naming.queued 就要写 sessionEnv']);
  // 能自动交接的四家，抽掉认用户输入的那一项就不让加载：认不出会把刚说的话连窗口一起关掉
  for (const agent of agentList.filter((a) => a.window?.handoff))
    assert.throws(() => checkAgent({ ...agent, window: { ...agent.window, input: undefined } }), /写了 window\.handoff 就要写 window\.input/, agent.id);
});

test('搬过来的边角情况：没内容的输入照样算输入；登记文件坏成 null 的跳过', (t) => {
  assert.equal(agentOf('agy').window.input({ type: 'USER_INPUT' }), '', '不能当成没有新输入，旧窗会被关掉');
  assert.equal(agentOf('agy').window.input({ type: 'PLANNER_RESPONSE' }), undefined);
  const hook = { type: 'text', text: '<hook_result hook_event="UserPromptSubmit">x</hook_result>' };
  assert.equal(agentOf('kimi').window.input({ type: 'turn.prompt', origin: { kind: 'user' }, input: [hook, { type: 'image_url' }] }), '', '只发图：是输入，但钩子的话不算它的文字');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'sessions'));
  fs.writeFileSync(path.join(home, 'sessions', '1.json'), 'null');
  fs.writeFileSync(path.join(home, 'sessions', '2.json'), JSON.stringify({ sessionId: 's', name: '甲' }));
  assert.deepEqual(agentOf('claude').window.sessionsOf(home).map(({ row }) => row.name), ['甲']);
});

test('Pi 1.12 原生页脚和扩展状态，名字必须完整，未命名占位不能核名', () => {
  const { composer, naming } = agentOf('pi').window;
  const frame = '─'.repeat(90);
  const show = (...lines) => [frame, '  ', frame, ...lines].join('\n');
  for (const stats of ['?/200k', '0.0%/1.0M (auto)  no-model',
    '↑2.5k ↓340 R12k W45 CH90.5% $0.017 (sub) 25.1%/200k (auto)  (demo) mock • high',
    '$0.000 (payg) 1.2%/128k • xp  mock • thinking off → other • low']) {
    assert.equal(composer.whileBusy(show('~/demo (main)', stats)), 'empty');
    assert.ok(naming.startupTitle(show('~/demo (main) • 示例', stats, '索引就绪'), '示例'));
    assert.ok(!naming.startupTitle(show('~/demo (main) • 示例...', stats), '示例'));
  }
  const custom = name => show('demo（off）', name, '上下文已用 <1万', '额度 暂无数据', '~/demo', '权限 暂无数据', 'index ready');
  assert.ok(naming.startupTitle(custom('示例'), '示例'));
  for (const name of ['未命名会话', '示例…']) {
    assert.equal(composer.whileBusy(custom(name)), 'empty');
    assert.ok(!naming.startupTitle(custom(name), name));
  }
});

test('Pi 目录信任适配器必须同时提供读写', () => {
  const agent = checkAgent(agentOf('pi'));
  for (const key of ['state', 'write']) {
    assert.equal(typeof agent.trust[key], 'function');
    assert.deepEqual(missingParts({ ...agent, trust: { ...agent.trust, [key]: undefined } }),
      ['写了 trust 就要写 trust.' + key]);
  }
});
