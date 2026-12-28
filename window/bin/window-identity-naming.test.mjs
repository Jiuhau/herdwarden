import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { identifyWindow, paneIdentity, readWindowRegistration, writeWindowRegistration } from './window-identity.mjs';
import { sessionTitle as kimiSessionTitle } from '../../src/agents/kimi-window.mjs';
import { awaitReadyProbe, completeClaudePending, ensureProvisionalName, sweepPlaceholderTabs, nameCurrentWindow, nativeReadback, normalizeWindowName, provisionalName, shellPromptShown, startNamedWindow, submitDispatchedPrompt, syncObservedTitle } from './window-naming.mjs';

const expected = '续2·这一轮的名字';
const childTask = 'X:\\docs\\交接\\项目\\任务\\任务.md';
const live = (client = 'codex', id = 'w4:p10', sid = 'session-one', options = {}) => ({
  pane_id: id, tab_id: 'w4:t1', workspace_id: 'w4', terminal_id: 'terminal-' + id,
  cwd: 'X:/fixture',
  terminal_title_stripped: '主窗口 | 不能拿来当权限', agent: client,
  agent_session: { agent: client, kind: 'id', value: sid, source: 'herdr:' + (client === 'agy' ? 'antigravity_cli' : client) },
  ...options,
});
const baseEnv = { HERDR_ENV: '1', HERDR_PANE_ID: 'w4:p10', HERDR_TAB_ID: 'w4:t99', HERDR_WORKSPACE_ID: 'w4' };
const env = { ...baseEnv, CODEX_THREAD_ID: 'session-one' };
const markers = { DISPATCH_ROLE: 'child', DISPATCH_TOKEN: 'new-launch', DISPATCH_MAIN_PANE: 'w4:p11', AI_POOL_TASK: childTask };
function fixture({ caller = live(), parent = live('claude', 'w4:p11', 'parent-id'), label = '之前的标签',
  renameFails = false, renameNoChange = false, previousGet, paneCount = 1, number = 3, beforeTabGet } = {}) {
  const calls = [];
  function herdr(...a) {
    calls.push(a);
    const [area, op, id, name] = a;
    if (area === 'pane' && op === 'current') return { result: { pane: caller } };
    if (area === 'pane' && op === 'get') {
      return { result: { pane: id === caller.pane_id ? previousGet?.() || caller : id === parent?.pane_id ? parent : null } };
    }
    if (area === 'tab' && op === 'get') {
      label = beforeTabGet?.(label) ?? label;
      return { result: { tab: { tab_id: id, workspace_id: 'w4', label, number, pane_count: paneCount } } };
    }
    if (area === 'tab' && op === 'rename') {
      if (renameFails) throw new Error('fixture rename failure');
      if (!renameNoChange) label = name;
      return { result: { accepted: true } };
    }
    assert.fail('unexpected Herdr command ' + a.join(' '));
  }
  return { herdr, calls, caller, parent };
}
const inspect = (f, options = {}) => identifyWindow({ env, ...f, readRegistration: () => null, ...options });
const noWrites = (calls) => calls.every(([area, op]) => area === 'pane' || (area === 'tab' && op === 'get'));
// 标签不等会话名：允许改标签，但除此之外不许写别的。
const tabRenameOnly = (calls) => calls.some(([area, op]) => area === 'tab' && op === 'rename') &&
  calls.every(([area]) => area === 'pane' || area === 'tab');

test('a placeholder tab gets a provisional name from the working directory; a named or shared tab is left alone', () => {
  assert.equal(provisionalName('X:/projects/side-panel'), '未命名·side-panel');
  assert.equal(provisionalName(''), '未命名·新窗口');

  const fresh = fixture({ caller: live('claude'), label: '3' });
  const got = ensureProvisionalName({ ...fresh, cwd: 'X:/scratch', identify: () => inspect(fresh, { env: baseEnv, client: 'claude', sessionId: 'session-one' }) });
  assert.deepEqual([got.changed, got.name], [true, '未命名·scratch']);
  assert.equal(fresh.calls.some(([area, op]) => area === 'tab' && op === 'rename'), true);

  for (const options of [{ label: '中控台·架构梳理' }, { label: '3', paneCount: 2 }]) {
    const f = fixture({ caller: live('claude'), ...options });
    const skipped = ensureProvisionalName({ ...f, cwd: 'X:/scratch', identify: () => inspect(f, { env: baseEnv, client: 'claude', sessionId: 'session-one' }) });
    assert.equal(skipped.changed, false);
    assert.equal(noWrites(f.calls), true);
  }
});

test('the sweep names every placeholder tab, keeps real names, and disambiguates同目录的裸窗', () => {
  const tabs = [
    { tab_id: 't1', workspace_id: 'w4', label: '4', pane_count: 1 },      // 裸的，补名
    { tab_id: 't2', workspace_id: 'w4', label: '已经有名字', pane_count: 1 }, // 有名字，不动
    { tab_id: 't3', workspace_id: 'w4', label: '6', pane_count: 1 },      // 同目录第二个裸窗，要区分
    { tab_id: 't4', workspace_id: 'w4', label: '8', pane_count: 2 },      // 共享标签，不碰
    { tab_id: 't5', workspace_id: 'w1', label: '1', pane_count: 1 },      // 别的工作区，各算各的
  ];
  const panes = [
    { pane_id: 'w4:pA1', tab_id: 't1', cwd: 'X:\\scratch' },
    { pane_id: 'w4:pA2', tab_id: 't2', cwd: 'X:\\scratch' },
    { pane_id: 'w4:pA3', tab_id: 't3', cwd: 'X:\\scratch' },
    { pane_id: 'w4:pA4', tab_id: 't4', cwd: 'X:\\scratch' },
    { pane_id: 'w1:pB1', tab_id: 't5', cwd: 'X:\\projects\\game-platform' },
  ];
  const renames = [];
  const herdr = (area, op, id, name) => {
    if (area === 'tab' && op === 'list') return { result: { tabs } };
    if (area === 'pane' && op === 'list') return { result: { panes } };
    if (area === 'tab' && op === 'rename') {
      renames.push([id, name]);
      tabs.find((t) => t.tab_id === id).label = name;
      return { result: { accepted: true } };
    }
    if (area === 'tab' && op === 'get') return { result: { tab: tabs.find((t) => t.tab_id === id) } };
    assert.fail('unexpected ' + area + ' ' + op);
  };
  const done = sweepPlaceholderTabs({ herdr });
  assert.deepEqual(renames, [['t1', '未命名·scratch'], ['t3', '未命名·scratch·A3'], ['t5', '未命名·game-platform']]);
  assert.equal(done.length, 3);
  assert.equal(tabs.find((t) => t.tab_id === 't2').label, '已经有名字');
  assert.equal(tabs.find((t) => t.tab_id === 't4').label, '8');
});

test('native status names update only their own single-pane temporary header', async () => {
  for (const client of ['claude', 'kimi', 'codex']) for (const paneCount of [1, 2]) {
    const f = fixture({ caller: live(client), paneCount, label: '未命名·fixture' });
    const readTitle = () => ({ title: expected, custom: true });
    const opts = { ...f, readTitle, identify: () => inspect(f, { env: baseEnv, client, sessionId: 'session-one' }) };
    assert.equal(await syncObservedTitle({ client, sessionId: 'session-one', observed: '旧快照' }, opts), false);
    assert.equal(noWrites(f.calls), true);
    assert.equal(await syncObservedTitle({ client, sessionId: 'session-one', observed: expected }, opts), paneCount === 1);
    assert.equal(f.calls.filter(a => a[0] === 'tab' && a[1] === 'rename').length, paneCount === 1 ? 1 : 0);
  }
});

test('all four passive adapters preserve custom labels and fill only exact placeholders', async () => {
  for (const client of ['claude', 'kimi', 'codex', 'agy']) {
    for (const [label, allowed] of [['手动标签', false], ['99', false], ['未命名·other', false],
      ['未命名·fixture·wrong', false], ['dp-custom', false], ['', true], ['3', true],
      ['未命名·fixture', true], ['未命名·fixture·10', true], ['未命名·fixture·110', true]]) {
      const f = fixture({ caller: live(client, 'w4:p110'), label });
      const paneEnv = { ...baseEnv, HERDR_PANE_ID: f.caller.pane_id };
      const opts = { ...f, env: paneEnv, readTitle: () => ({ title: expected, custom: true }),
        identify: () => inspect(f, { env: paneEnv, client, sessionId: 'session-one' }) };
      const result = client === 'agy'
        ? (await nameCurrentWindow(expected, { ...opts, mode: 'existing', singlePaneOnly: true })).complete
        : await syncObservedTitle({ client, sessionId: 'session-one', observed: expected }, opts);
      assert.equal(result, allowed, `${client}: ${label}`);
      assert.equal(f.calls.filter(a => a[0] === 'tab' && a[1] === 'rename').length, allowed ? 1 : 0);
    }
  }
});

test('passive repair keeps a manual label written between initial read and rename', async () => {
  let reads = 0;
  const f = fixture({ label: '未命名·fixture', beforeTabGet: label => ++reads >= 3 ? '刚手动改名' : label });
  assert.equal(await syncObservedTitle({ client: 'codex', sessionId: 'session-one', observed: expected }, {
    ...f, env, readTitle: () => ({ title: expected }), identify: () => inspect(f),
  }), false);
  assert.equal(noWrites(f.calls), true);
});

test('passive repair stops when the persisted native title changes before mutation', async () => {
  let reads = 0;
  const f = fixture({ label: '未命名·fixture' });
  assert.equal(await syncObservedTitle({ client: 'codex', sessionId: 'session-one', observed: expected }, {
    ...f, env, readTitle: () => ({ title: ++reads >= 3 ? '更新后的正式名' : expected }), identify: () => inspect(f),
  }), false);
  assert.equal(noWrites(f.calls), true);
});

test('Claude queued rename waits for idle and an empty live prompt, then submits once before syncing', async () => {
  for (const draft of ['', '正在输入']) {
    const f = fixture({ caller: live('claude') });
    const args = { client: 'claude', sessionId: 'session-one', pending: expected };
    let status = 'working', title = null, sent = 0;
    const herdr = (...a) => {
      if (a[0] === 'agent' && a[1] === 'get') return { result: { agent: { ...f.caller, agent_status: status } } };
      if (a[0] === 'pane' && a[1] === 'wait-output') return { result: { read: { ...f.caller, text: `──────────\n❯ ${draft}\n──────────\n  状态栏` } } };
      if (a[0] === 'agent' && a[1] === 'prompt') {
        assert.deepEqual(a, ['agent', 'prompt', f.caller.pane_id, '/rename ' + expected]);
        assert.equal(status, 'idle');
        assert.equal(noWrites(f.calls), true);
        sent++;
        title = expected;
        return {};
      }
      return f.herdr(...a);
    };
    const opts = { herdr, readTitle: () => ({ title, pending: expected }), attempts: 2,
      identify: () => inspect(f, { env: baseEnv, client: 'claude', sessionId: 'session-one' }),
      wait: () => { status = 'idle'; }, complete: (name, options) => completeClaudePending(name, { ...options, acknowledge: () => {} }) };
    assert.equal(await syncObservedTitle(args, { ...opts, claimSubmit: () => false }), false);
    assert.equal(sent, 0);
    status = 'working';
    assert.equal(await syncObservedTitle(args, opts), !draft);
    assert.equal(sent, draft ? 0 : 1);
  }
});

test('Kimi reads the exact on-disk custom title without enumerating the CLI session list', (t) => {
  const home = fs.mkdtempSync(path.join(process.env.HERDWARDEN_FIXTURE_TEMP || os.tmpdir(), 'herdr-fixture-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sid = 'kimi-current';
  const put = (project, state) => {
    const dir = path.join(home, 'sessions', project, sid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  };
  put('work', { id: sid, title: expected, titleKind: 'custom' });
  const read = () => nativeReadback({ client: 'kimi', sessionId: sid }, { KIMI_CODE_HOME: home }, home);
  assert.deepEqual(read(), { title: expected, custom: true });
  put('duplicate', { id: sid, title: '另一条', titleKind: 'custom' });
  assert.deepEqual(read(), { title: null });
});

test('manual window is ordinary even when its display name or role env says main', () => {
  const f = fixture();
  const result = inspect(f, { env: { ...env, DISPATCH_ROLE: 'main' } });
  assert.equal(result.role, 'ordinary');
  assert.equal(result.canDispatch, true);
  assert.equal(result.tabId, 'w4:t1'); // live tab, not the inherited launch-time tab
});

test('a registered main binds pane, terminal and native session, not either name', () => {
  const f = fixture({ caller: live('codex', 'w4:p10', 'session-one', { terminal_title_stripped: '改过的显示名' }) });
  const record = { role: 'main', window: { ...paneIdentity(f.caller), tabId: 'w4:t44', name: '旧名' } };
  assert.equal(inspect(f, { readRegistration: () => record }).role, 'main');
  const reused = fixture({ caller: live('codex', 'w4:p10', 'another-session') });
  const newSession = inspect(reused, { env: { ...env, CODEX_THREAD_ID: 'another-session' }, readRegistration: () => record });
  assert.equal(newSession.role, 'ordinary');
  assert.equal(newSession.canDispatch, true);
});

test('registered child remains restricted with dirty route env, and a reused parent cannot receive the route', () => {
  const f = fixture();
  const parent = { ...paneIdentity(f.parent), name: '仅显示用途' };
  const record = { role: 'child', window: paneIdentity(f.caller), parent, task: childTask, token: markers.DISPATCH_TOKEN };
  const dirs = { readRegistration: () => record };
  const child = inspect(f, { env: { ...env, ...markers }, ...dirs });
  assert.deepEqual([child.role, child.canDispatch, child.parent.sessionId], ['child', false, 'parent-id']);
  // Herdr restart: plain resume drops all dispatch variables; the registration still binds the route.
  const resumed = inspect(f, dirs);
  assert.deepEqual([resumed.role, resumed.canDispatch, resumed.parent?.sessionId, resumed.reason], ['child', false, 'parent-id', 'registered-child']);
  const dirty = inspect(f, { env: { ...env, ...markers, DISPATCH_TOKEN: 'wrong-token' }, ...dirs });
  assert.deepEqual([dirty.role, dirty.canDispatch, dirty.parent], ['child', false, null]);
  const fake = fixture({ parent: live('claude', 'w4:p11', 'unrelated') });
  assert.equal(inspect(fake, { env: { ...env, ...markers }, ...dirs }).parent, null);
});

test('带着子窗标记却没有对得上的登记：不当子窗，也不能派活；台账里有它也一样', () => {
  const f = fixture();
  for (const token of ['', markers.DISPATCH_TOKEN]) {
    const seen = inspect(f, { env: { ...env, ...markers, DISPATCH_TOKEN: token }, readLegacy: () => assert.fail('不再翻台账') });
    assert.deepEqual([seen.role, seen.parent, seen.task, seen.canDispatch, seen.reason], ['ordinary', null, null, false, 'unverified-child-marker']);
  }
});

test('conflicting client, mismatched session, wrong pane and absent session are not authorized', () => {
  assert.equal(inspect(fixture(), { env: { ...env, CLAUDE_CODE_SESSION_ID: 'stale' } }).reason, 'conflicting-session-environment');
  assert.equal(inspect(fixture(), { env: { ...env, CODEX_THREAD_ID: 'stale' } }).reason, 'herdr-session-mismatch');
  assert.equal(inspect(fixture(), { env: { ...env, HERDR_PANE_ID: 'w4:p99' } }).reason, 'herdr-pane-mismatch');
  assert.equal(inspect(fixture({ caller: live('codex', 'w4:p10', 'session-one', { agent_session: null }) })).reason, 'herdr-session-missing');
  assert.equal(inspect(fixture(), { readRegistration: () => { throw new Error('parse'); } }).canDispatch, false);
});

test('Kimi verifies the native session variable and still accepts the legacy name', () => {
  const f = fixture({ caller: live('kimi') });
  const check = (vars) => inspect(f, { env: { ...baseEnv, ...vars } });
  const native = check({ KIMI_CODE_SESSION_ID: 'session-one' });
  assert.deepEqual([native.client, native.verified, native.canDispatch], ['kimi', true, true]);
  assert.equal(check({ KIMI_SESSION_ID: 'session-one' }).verified, true);
  assert.equal(check({ KIMI_CODE_SESSION_ID: 'session-one', KIMI_SESSION_ID: 'stale' }).verified, true);
  assert.equal(check({ KIMI_CODE_SESSION_ID: 'stale', KIMI_SESSION_ID: 'session-one' }).reason, 'herdr-session-mismatch');
  assert.equal(check({ KIMI_CODE_SESSION_ID: 'session-one', CODEX_THREAD_ID: 'other' }).reason, 'conflicting-session-environment');
});

test('registration uses real file shapes from isolated fixtures', (t) => {
  const root = fs.mkdtempSync(path.join(process.env.HERDWARDEN_FIXTURE_TEMP || os.tmpdir(), 'herdr-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture();
  const window = paneIdentity(f.caller);
  const parent = paneIdentity(f.parent);
  const dir = path.join(root, '项目', '任务');
  const task = path.join(dir, '任务.md');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(task, '# 示例');
  const reg = writeWindowRegistration({ role: 'child', window, parent, task, token: 'fixture', root });
  assert.deepEqual(readWindowRegistration(window.paneId, { root }), reg);
  assert.deepEqual(writeWindowRegistration({ role: 'child', window, parent, task, token: 'fixture', root }), reg);
  assert.throws(() => writeWindowRegistration({ role: 'child', window, parent: window, task, token: 'fixture', root }));
});

test('Codex uses the exact verified native session, and only then renames the tab', async () => {
  const f = fixture();
  let title = '旧名';
  const r = await nameCurrentWindow('  ' + expected + '\r\n', {
    ...f, env, identify: () => inspect(f), readTitle: () => ({ title }),
    apply: async (name, identity) => { assert.equal(identity.sessionId, 'session-one'); title = name; },
  });
  assert.equal(r.complete, true);
  assert.deepEqual([r.name, r.session.status, r.tab.status], [expected, 'verified', 'verified']);
  assert.deepEqual(f.calls.filter((a) => a[1] === 'rename'), [['tab', 'rename', 'w4:t1', expected]]);
});

test('Codex verify does not change either layer; failure never renames the tab', async () => {
  const f = fixture({ label: expected });
  const identity = () => inspect(f);
  let title = '';
  const opts = { ...f, identify: identity, readTitle: () => ({ title }), apply: () => { throw Error('fixture'); } };
  const before = await nameCurrentWindow(expected, opts);
  assert.equal(before.session.status, 'failed');
  assert.equal(before.complete, false);
  const incomplete = await nameCurrentWindow(expected, { ...opts, mode: 'verify' });
  assert.deepEqual([incomplete.session.status, incomplete.tab.status], ['unverified', 'verified']);
  title = expected;
  assert.equal((await nameCurrentWindow(expected, { ...opts, mode: 'verify' })).complete, true);
  assert.equal(noWrites(f.calls), true);
});

test('Claude pending still waits for the native title, but its tab is renamed right away', async () => {
  const f = fixture({ caller: live('claude') });
  const nativeEnv = { ...baseEnv, CLAUDE_CODE_SESSION_ID: 'session-one' };
  let state = {};
  const opts = { ...f, env: nativeEnv, identify: () => inspect(f, { env: nativeEnv }),
    readTitle: () => state, apply: async (name) => { state.pending = name; } };
  const r = await nameCurrentWindow(expected, opts);
  assert.deepEqual([r.session.status, r.tab.status, r.complete], ['pending', 'verified', false]);
  assert.equal(r.visible, true); // 别人已经能按新名字找到本窗
  assert.equal(tabRenameOnly(f.calls), true);
  f.calls.length = 0;
  state = { title: expected }; // simulate the original UserPromptSubmit native title application
  assert.equal((await nameCurrentWindow(expected, opts)).complete, true);
});

test('Claude pending completion waits for the native title and keeps the file on tab failure', async (t) => {
  const home = fs.mkdtempSync(path.join(process.env.HERDWARDEN_FIXTURE_TEMP || os.tmpdir(), 'herdr-fixture-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const record = path.join(home, '.claude', 'window-title-pending', 'session-one.txt');
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, expected);
  const nativeEnv = { ...baseEnv, CLAUDE_CODE_SESSION_ID: 'session-one' };
  const f = fixture({ caller: live('claude'), renameFails: true });
  let title = null;
  const options = (fx) => ({ ...fx, home, env: nativeEnv, identify: () => inspect(fx, { env: nativeEnv }),
    readTitle: () => ({ title, pending: fs.readFileSync(record, 'utf8') }) });
  const first = await completeClaudePending(expected, { ...options(f), wait: () => {
    assert.equal(noWrites(f.calls), true);
    title = expected;
  } });
  assert.deepEqual([first.session.status, first.tab.status, first.complete], ['verified', 'failed', false]);
  assert.equal(fs.readFileSync(record, 'utf8'), expected);
  const retry = fixture({ caller: live('claude') });
  assert.equal((await completeClaudePending(expected, options(retry))).complete, true);
  assert.equal(fs.existsSync(record), false);
});

test('Claude pending completion times out or stops on a replaced request without touching the tab', async () => {
  const f = fixture({ caller: live('claude') });
  const env = { ...baseEnv, CLAUDE_CODE_SESSION_ID: 'session-one' };
  let pending = expected;
  const opts = { ...f, env, identify: () => inspect(f, { env }), readTitle: () => ({ title: null, pending }),
    acknowledge: () => assert.fail('must not acknowledge incomplete rename') };
  await assert.rejects(completeClaudePending(expected, { ...opts, wait: () => {} }), /尚未应用/);
  await assert.rejects(completeClaudePending(expected, { ...opts, wait: () => { pending = '新登记名'; } }), /登记已变更/);
  assert.equal(noWrites(f.calls), true);
});

test('Claude outside Herdr acknowledges only an applied native title', async () => {
  const env = { CLAUDE_CODE_SESSION_ID: 'session-one' };
  let acknowledged = false;
  const result = await completeClaudePending(expected, {
    env, readTitle: () => ({ title: expected, pending: expected }),
    herdr: () => assert.fail('outside Herdr'), acknowledge: () => { acknowledged = true; },
  });
  assert.deepEqual([result.complete, result.tab.status, acknowledged], [true, 'not-applicable', true]);
});

test('agy mutation without native readback still renames the tab and reports the native layer unverified', async () => {
  const f = fixture({ caller: live('agy'), renameNoChange: true });
  const nativeEnv = { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: 'session-one' };
  const opts = { ...f, env: nativeEnv, identify: () => inspect(f, { env: nativeEnv }),
    readTitle: () => ({ title: '旧名字' }), apply: async (title, id) => {
      assert.equal(title, expected);
      assert.equal(id.sessionId, 'session-one');
    } };
  const r = await nameCurrentWindow(expected, opts);
  // 标签那次改写发出去了，只是这个 fixture 让它没生效，所以标签层也报没回读到。
  assert.deepEqual([r.session.status, r.tab.status, r.complete], ['unverified', 'unverified', false]);
  assert.equal(tabRenameOnly(f.calls), true);
});

test('agy reports tab failure without caching completion and can retry without reapplying its native title', async (t) => {
  const home = fs.mkdtempSync(path.join(process.env.HERDWARDEN_FIXTURE_TEMP || os.tmpdir(), 'herdr-fixture-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agyRoot = path.join(home, '.gemini', 'antigravity-cli');
  const annotation = path.join(agyRoot, 'annotations', 'session-one.pbtxt');
  const cache = path.join(agyRoot, 'cache', 'named-session-one.txt');
  fs.mkdirSync(path.dirname(annotation), { recursive: true });
  const f = fixture({ caller: live('agy'), renameFails: true });
  const nativeEnv = { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: 'session-one' };
  const r = await nameCurrentWindow(expected, { ...f, home, env: nativeEnv, identify: () => inspect(f, { env: nativeEnv }),
    apply: async (name) => fs.writeFileSync(annotation, 'title: ' + JSON.stringify(name) + '\n') });
  assert.deepEqual([r.session.status, r.tab.status, r.complete], ['verified', 'failed', false]);
  assert.equal(fs.existsSync(cache), false);

  const retry = fixture({ caller: live('agy'), label: '未命名·fixture' });
  const recovered = await nameCurrentWindow(expected, { ...retry, home, env: nativeEnv, mode: 'existing', singlePaneOnly: true,
    identify: () => inspect(retry, { env: nativeEnv }),
    apply: () => assert.fail('native title is already correct') });
  assert.deepEqual([recovered.session.status, recovered.tab.status, recovered.complete], ['verified', 'verified', true]);
  assert.equal(fs.existsSync(cache), false);
});

test('agy passive repair will not rename a shared tab, stale title or mismatched session', async () => {
  const nativeEnv = { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: 'session-one' };
  for (const [env, paneCount, nativeTitle] of [
    [nativeEnv, 2, expected], [nativeEnv, 1, 'changed'], [{ ...nativeEnv, ANTIGRAVITY_CONVERSATION_ID: 'wrong' }, 1, expected],
  ]) {
    const f = fixture({ caller: live('agy'), paneCount });
    const result = await nameCurrentWindow(expected, { ...f, env, mode: 'existing', singlePaneOnly: true,
      identify: () => inspect(f, { env }), readTitle: () => ({ title: nativeTitle }),
      apply: () => assert.fail('passive repair should not write native data') });
    assert.equal(result.complete, false);
    assert.equal(noWrites(f.calls), true);
  }
});

test('client failure leaves the original tab untouched; conflict performs no mutation', async () => {
  const f = fixture({ caller: live('claude') });
  const nativeEnv = { ...baseEnv, CLAUDE_CODE_SESSION_ID: 'session-one' };
  const opts = { ...f, readTitle: () => ({}), apply: () => { throw new Error('fixture failure'); } };
  const r = await nameCurrentWindow(expected, { ...opts, identify: () => inspect(f, { env: nativeEnv }) });
  assert.deepEqual([r.session.status, r.tab.status, r.complete], ['failed', 'unchanged', false]);
  assert.equal(noWrites(f.calls), true);
  f.calls.length = 0;
  const dirty = await nameCurrentWindow(expected, { ...opts, identify: () => inspect(f, { env: { ...nativeEnv, CODEX_THREAD_ID: 'stale' } }) });
  assert.deepEqual([dirty.session.status, dirty.tab.status], ['blocked', 'blocked']);
  assert.equal(noWrites(f.calls), true);
});

test('a session replaced after initial resolution cannot be renamed at either layer', async () => {
  const f = fixture({ previousGet: () => live('codex', 'w4:p10', 'replacement') });
  const r = await nameCurrentWindow(expected, { ...f, identify: () => inspect(f), readTitle: () => ({}),
    apply: () => assert.fail('must not rename a replacement session') });
  assert.deepEqual([r.session.status, r.tab.status], ['failed', 'failed']);
  assert.equal(noWrites(f.calls), true);
});

test('late pane move cannot rename the old tab', async () => {
  let gets = 0;
  const f = fixture({ previousGet: () => ++gets === 2
    ? live('codex', 'w4:p10', 'session-one', { tab_id: 'w4:t2' })
    : null });
  const result = await nameCurrentWindow(expected, { ...f, identify: () => inspect(f), readTitle: () => ({ title: expected }) });
  assert.equal(result.complete, false);
  assert.equal(noWrites(f.calls), true);
});

test('Kimi requires a verified Herdr session to mutate; dsh remains unsupported', async () => {
  const f = fixture({ caller: live('kimi'), label: expected });
  const k = await nameCurrentWindow(expected, { ...f, readTitle: () => ({}),
    identify: () => identifyWindow({ env: { KIMI_CODE_SESSION_ID: 'session-one' } }),
    apply: () => assert.fail('must not rename an unverified session') });
  assert.deepEqual([k.session.status, k.tab.status, k.complete], ['unavailable', 'not-applicable', false]);
  assert.equal(noWrites(f.calls), true);
  const d = await nameCurrentWindow(expected, { ...f, identify: () => identifyWindow({ env: {}, client: 'dsh' }) });
  assert.deepEqual([d.session.status, d.tab.status], ['unsupported', 'not-applicable']);
});

function activeKimiFixture({ status = 'working', input = '>', replaceBeforeSubmit = false,
  readiness = { interactive_ready: true } } = {}) {
  const f = fixture({ caller: live('kimi') });
  const nativeEnv = { ...baseEnv, KIMI_CODE_SESSION_ID: 'session-one' };
  const order = [];
  let title = '原来的多轮会话名';
  let captured = false;
  const readTitle = ({ sessionId }) => {
    if (title === expected) order.push('native readback');
    return { title: kimiSessionTitle(JSON.stringify([{ id: 'session-one', title }, { id: 'unrelated', title: expected }]), sessionId) };
  };
  function herdr(...args) {
    const [part, op, pane] = args;
    if (part === 'agent' && op === 'get') {
      assert.equal(pane, f.caller.pane_id);
      return { result: { agent: { ...f.caller, agent_status: status, ...readiness } } };
    }
    if (part === 'pane' && op === 'wait-output') {
      assert.deepEqual(args.slice(2, 7), [f.caller.pane_id, '--source', 'visible', '--lines', '12']);
      captured = true;
      return { result: { read: { ...f.caller, text: '  Earlier conversation\n ╭──────╮ \n │ >    │ \n ╰──────╯ \n' +
        '  Running tool\n ╭──────╮ \n │ ' + input + ' │ \n' + (input.includes('\n') ? '' : ' ╰──────╯ \n') +
        ' Statusline\n' } } };
    }
    if (part === 'pane' && op === 'get' && captured && replaceBeforeSubmit) {
      return { result: { pane: live('kimi', pane, 'replacement') } };
    }
    if (part === 'agent' && op === 'prompt') {
      assert.deepEqual(args.slice(2), [f.caller.pane_id, '/title ' + expected]);
      order.push('native /title');
      title = expected;
      return {};
    }
    if (part === 'tab' && op === 'rename') order.push('tab rename');
    return f.herdr(...args);
  }
  return { ...f, order, opts: { env: nativeEnv, identify: () => inspect(f, { env: nativeEnv }), readTitle, herdr } };
}

test('active Kimi runs native /title in the session-owning TUI and verifies before renaming the tab', async () => {
  const { opts, order, calls } = activeKimiFixture();
  const readOnly = await nameCurrentWindow(expected, { ...opts, mode: 'verify' });
  assert.equal(readOnly.complete, false);
  assert.deepEqual(order, []);
  assert.equal(noWrites(calls), true);

  const result = await nameCurrentWindow(expected, opts);
  assert.deepEqual([result.session.status, result.tab.status, result.complete], ['verified', 'verified', true]);
  assert.equal(order[0], 'native /title');
  assert.ok(order.indexOf('native readback') < order.indexOf('tab rename'));
});

test('Kimi with omitted managed readiness can rename after confirming the visible input is empty', async () => {
  for (const state of [{ readiness: { screen_detection_skipped: true } }, { readiness: {}, status: 'idle' }]) {
    const { opts, order } = activeKimiFixture(state);
    const result = await nameCurrentWindow(expected, opts);
    assert.deepEqual([result.session.status, result.tab.status, result.complete], ['verified', 'verified', true]);
    assert.equal(order[0], 'native /title');
    assert.ok(order.indexOf('native readback') < order.indexOf('tab rename'));
  }
});

test('Kimi leaves drafts, shell input, unready launches, blocked prompts, and a replaced session alone', async () => {
  const hookOnly = { screen_detection_skipped: true };
  for (const state of [{ input: '> unsent draft', readiness: hookOnly }, { input: '!', readiness: hookOnly },
    { status: 'blocked', readiness: hookOnly }, { readiness: { ...hookOnly, launch_pending: true } },
    { readiness: { ...hookOnly, interactive_ready: false } }, { replaceBeforeSubmit: true, readiness: hookOnly }]) {
    const { opts, order, calls } = activeKimiFixture(state);
    const result = await nameCurrentWindow(expected, opts);
    assert.equal(result.session.status, 'failed');
    assert.equal(result.complete, false);
    assert.deepEqual(order, []);
    assert.equal(noWrites(calls), true);
  }
});

test('Kimi still gets its Herdr label when the exact native title fails readback', async () => {
  const f = fixture({ caller: live('kimi') });
  const result = await nameCurrentWindow(expected, { ...f,
    identify: () => inspect(f, { env: { ...baseEnv, KIMI_CODE_SESSION_ID: 'session-one' } }),
    apply: () => {}, readTitle: () => ({ title: kimiSessionTitle(JSON.stringify([
      { id: 'unrelated', title: expected }, { id: 'session-one', title: '旧名字' },
    ]), 'session-one') }),
  });
  assert.deepEqual([result.session.status, result.tab.status, result.complete], ['unverified', 'verified', false]);
  assert.equal(result.visible, true);
  assert.equal(tabRenameOnly(f.calls), true);
});

test('native readback matches only the exact session and ignores agy cache, other sessions and derived Claude names', (t) => {
  const home = fs.mkdtempSync(path.join(process.env.HERDWARDEN_FIXTURE_TEMP || os.tmpdir(), 'herdr-fixture-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  function put(rel, text) {
    const file = path.join(home, ...rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  put(['.codex', 'session_index.jsonl'], '{"id":"session-one","thread_name":"最旧"}\n' +
    JSON.stringify({ id: 'session-one', thread_name: expected }) + '\n{"id":"session-else","thread_name":"别的会话"}\n');
  put(['.gemini', 'antigravity-cli', 'cache', 'named-session-one.txt'], expected);
  put(['.gemini', 'antigravity-cli', 'annotations', 'session-one.pbtxt'], 'title: "实际"\n');
  put(['.claude', 'sessions', '12.json'], JSON.stringify({ sessionId: 'session-one', name: expected, nameSource: 'derived' }));
  put(['.claude', 'window-title-pending', 'session-one.txt'], expected);
  assert.equal(nativeReadback({ client: 'codex', sessionId: 'session-one' }, {}, home).title, expected);
  assert.equal(nativeReadback({ client: 'agy', sessionId: 'session-one' }, {}, home).title, '实际');
  assert.deepEqual(nativeReadback({ client: 'claude', sessionId: 'session-one' }, {}, home), { title: null, pending: expected });
});

function launchNew({ herdr, start, ...options }) {
  let sent = false;
  return startNamedWindow({ ...options, start: (...args) => { sent = true; return start(...args); },
    herdr: (area, op, id, ...rest) => {
      if (!sent && area === 'pane') {
        if (op === 'get') return { result: { pane: { ...herdr(area, op, id).result.pane, agent: null, agent_session: null } } };
        if (op === 'read') return 'PS X:/fixture>';
        if (op === 'process-info') return { result: { process_info: { pane_id: options.anchor.paneId, shell_pid: 10, foreground_processes: [{ pid: 10 }] } } };
      }
      return herdr(area, op, id, ...rest);
    } });
}

test('Codex startup timeout can recover only when the exact native readiness is verified', async () => {
  for (const verified of [true, false]) {
    const f = fixture({ label: expected });
    let starts = 0, recovery = null;
    const launch = launchNew({ name: expected, kind: 'codex', anchor: paneIdentity(f.caller),
      initialCodexName: true, readyGraceMs: 0,
      start: (_args, prompt) => {
        starts++;
        assert.match(prompt, /^只做启动命名/);
        throw Error('herdr agent start 失败：{"error":{"code":"timeout","message":"timed out waiting for agent startup"}}');
      },
      readTitle: () => ({ title: expected }),
      verifyCodexReady: (window, { expectedPrompt }) => {
        assert.equal(window.sessionId, 'session-one');
        assert.match(expectedPrompt, /^只做启动命名/);
        return verified;
      },
      onCodexNativeReady: prompt => { recovery = prompt; },
      herdr: (...args) => {
        if (args[0] === 'pane' && args[1] === 'read') return { result: { read: { text: 'shell' } } };
        if (args[0] === 'agent' && args[1] === 'get') return { result: { agent: { ...f.caller, agent_status: 'unknown', interactive_ready: false } } };
        return f.herdr(...args);
      } });
    if (verified) {
      assert.equal((await launch).sessionId, 'session-one');
      assert.match(recovery, /^只做启动命名/);
    } else {
      await assert.rejects(launch, /timed out waiting for agent startup/);
      assert.equal(recovery, null);
    }
    assert.equal(starts, 1);
  }
});

test('shared launch verifies Kimi by exact native ID and renames the tab second', async () => {
  assert.equal(normalizeWindowName('  ' + expected + '  '), expected);
  assert.equal(normalizeWindowName('--pretend-option'), null);
  const f = fixture({ caller: live('kimi') });
  const order = [];
  let title = '';
  await launchNew({ name: expected, kind: 'kimi', anchor: paneIdentity(f.caller),
    start: (args) => { assert.deepEqual(args, []); order.push('start'); },
    readTitle: (identity) => ({ title: kimiSessionTitle(JSON.stringify([{ id: 'session-one', title }, { id: 'another', title: expected }]), identity.sessionId) }),
    herdr: (...args) => {
      if (args[0] === 'agent' && args[1] === 'get') return { result: { agent: { agent_status: 'idle', interactive_ready: true } } };
      if (args[0] === 'agent' && args[1] === 'prompt') {
        assert.deepEqual(args.slice(2), [f.caller.pane_id, '/title ' + expected]);
        order.push('kimi title'); title = expected; return {};
      }
      if (args[0] === 'tab' && args[1] === 'rename') order.push('tab label');
      return f.herdr(...args);
    } });
  assert.deepEqual(order, ['start', 'kimi title', 'tab label']);
  assert.equal(kimiSessionTitle('[{"id":"same","title":"x"},{"id":"same","title":"y"}]', 'same'), null);
});

test('Kimi fast READY stall can recover only a fresh reply in its own pane, then names natively', async () => {
  for (const mode of ['fresh', 'cached', 'missing', 'busy', 'replaced']) {
    const raw = live('kimi');
    let current = { ...raw, agent_session: null, agent_status: 'idle', interactive_ready: true };
    let replied = false, named = false, prompts = 0;
    const f = fixture({ caller: raw, previousGet: () => current });
    const start = startNamedWindow({ name: expected, kind: 'kimi', anchor: paneIdentity(current), start: null, readyGraceMs: 0,
      readTitle: () => ({ title: named ? expected : '仅回复 READY' }),
      herdr: (...args) => {
        const [area, op, , text] = args;
        if (area === 'agent' && op === 'get') return { result: { agent: current } };
        if (area === 'agent' && op === 'read') return replied || mode === 'cached' ? 'header\n  READY\nfooter' : '仅回复 READY，不要读取任务和调用工具。';
        if (area === 'agent' && op === 'prompt') {
          prompts++;
          if (text.startsWith('/title ')) { named = true; return {}; }
          replied = mode !== 'missing';
          current = { ...raw, terminal_id: mode === 'replaced' ? 'term-other' : raw.terminal_id,
            agent_status: mode === 'busy' ? 'working' : 'idle', interactive_ready: true };
          throw Object.assign(Error('wait missed working'), { code: 'agent_prompt_stalled' });
        }
        return f.herdr(...args);
      } });
    if (mode === 'fresh') {
      assert.equal((await start).sessionId, 'session-one');
      assert.equal(prompts, 2); // bootstrap and native /title, never task delivery
      assert.ok(f.calls.some(call => call[0] === 'tab' && call[1] === 'rename'));
    } else {
      await assert.rejects(start);
      assert.equal(prompts, 1);
      assert.equal(named, false);
      assert.ok(!f.calls.some(call => call[0] === 'tab' && call[1] === 'rename'));
    }
  }
});

// 2026-12-10 子·3256测试版：agy 报了 interactive_ready，但第一条启动命名提示被吞，输入框空着、
// 会话一直「未命名会话」，任务从没投递。锁住：证实没送达就重发一次；仍没送达要明确报「任务未投递」。
test('agy swallowed naming prompt is resent once; a second loss reports the task as undelivered', async () => {
  for (const mode of ['swallowed once', 'never lands', 'landed but slow']) {
    const raw = live('agy');
    const current = { ...raw, agent_status: 'idle', interactive_ready: true };
    let titled = false, onScreen = false, prompts = 0, text0 = '';
    const f = fixture({ caller: raw, previousGet: () => current });
    const start = startNamedWindow({ name: expected, kind: 'agy', anchor: paneIdentity(raw), start: null,
      readyGraceMs: 0, resendDelayMs: 0,
      readTitle: () => ({ title: titled ? expected : '未命名会话' }),
      herdr: (...args) => {
        const [area, op, , text] = args;
        if (area === 'agent' && op === 'get') return { result: { agent: current } };
        if (area === 'agent' && op === 'read') return onScreen ? 'banner\n> ' + text0 + '\n' : 'Antigravity CLI banner\n>\n';
        if (area === 'agent' && op === 'prompt') {
          prompts++;
          text0 = text;
          if (mode === 'landed but slow') onScreen = true;
          // 落地的命名命令在面板里同时改原生会话名和 Herdr 标签（window-name.mjs）
          if (mode === 'swallowed once' && prompts === 2) { onScreen = true; titled = true; f.herdr('tab', 'rename', raw.tab_id, expected); }
          throw Object.assign(Error('agent prompt produced no observed working or blocked state within 5000 ms'), { code: 'agent_prompt_stalled' });
        }
        return f.herdr(...args);
      } });
    if (mode === 'swallowed once') {
      assert.equal((await start).sessionId, 'session-one');
      assert.equal(prompts, 2, mode);
    } else if (mode === 'never lands') {
      await assert.rejects(start, /任务未投递/);
      assert.equal(prompts, 2, mode);
    } else {
      await assert.rejects(start, (e) => e.code === 'agent_prompt_stalled');
      assert.equal(prompts, 1, mode); // 屏上已有提示：可能只是慢，不重发
    }
  }
});

test('a stalled READY probe keeps polling until the pane answers, then gives up', async () => {
  for (const mode of ['late READY', 'never replies']) {
    let tries = 0, slept = 0, clock = 0;
    const failure = await awaitReadyProbe({
      graceMs: 55_000, interval: 1000,
      now: () => clock,
      wait: async (ms) => { slept++; clock += ms; },
      check: () => (mode === 'late READY' && ++tries > 3 ? null : Error('未读到独立 READY 回复')),
    });
    if (mode === 'late READY') {
      assert.equal(failure, null);
      assert.equal(slept, 3);
    } else {
      assert.match(failure.message, /未读到独立 READY 回复/);
      assert.equal(slept, 55);   // 轮询有上限，不会无限等
    }
  }
});


// 2026-12-22 14:11 面板 w4:pJW：Kimi 起来约 4 秒后才能接收输入，READY 探测被吞，输入框空着、会话没建。
test('a swallowed READY probe is resent once, only while idle, unchanged and absent from the screen', async () => {
  for (const mode of ['swallowed once', 'landed but slow', 'identity changed', 'session appeared', 'busy', 'unreadable', 'never lands']) {
    const raw = live('kimi');
    let current = { ...raw, agent_session: null, agent_status: 'idle', interactive_ready: true };
    let replied = false, onScreen = false, named = false, probe = '';
    const probes = [];
    const f = fixture({ caller: raw, previousGet: () => current });
    const start = startNamedWindow({ name: expected, kind: 'kimi', anchor: paneIdentity(current), start: null,
      readyGraceMs: 0, resendDelayMs: 0, readTitle: () => ({ title: named ? expected : '未命名会话' }),
      herdr: (...args) => {
        const [area, op, , text] = args;
        if (area === 'agent' && op === 'get') return { result: { agent: current } };
        if (area === 'agent' && op === 'read') {
          if (mode === 'unreadable' && probes.length) throw Error('fixture cannot read pane');
          if (replied) return 'banner\n> ' + probe + '\n● READY\n';
          return onScreen ? 'banner\n> ' + probe + '\n' : 'Kimi Code banner\n>\n';
        }
        if (area === 'agent' && op === 'prompt') {
          if (text.startsWith('/title ')) { named = true; return {}; }
          probe = text;
          probes.push(text);
          if (mode === 'swallowed once' && probes.length === 2) { replied = true; current = { ...raw, agent_status: 'idle', interactive_ready: true }; return {}; }
          if (mode === 'landed but slow') onScreen = true;
          if (mode === 'identity changed') current = { ...current, terminal_id: 'term-other' };
          if (mode === 'session appeared') current = { ...raw, agent_status: 'idle', interactive_ready: true };
          if (mode === 'busy') current = { ...current, agent_status: 'working' };
          throw Object.assign(Error('herdr agent prompt 失败：fixture stall ' + probes.length), { code: 'agent_prompt_stalled' });
        }
        return f.herdr(...args);
      } });
    if (mode === 'swallowed once') {
      assert.equal((await start).sessionId, 'session-one');
      assert.equal(named, true);
    } else {
      await assert.rejects(start, mode === 'identity changed' ? /新面板身份已变化/ : /fixture stall 1$/, mode);
      assert.equal(named, false, mode);
    }
    assert.equal(probes.length, ['swallowed once', 'never lands'].includes(mode) ? 2 : 1, mode);
    assert.equal(new Set(probes).size, 1, mode);
  }
});


test('actual task is sent once, and an old READY completion is not task acceptance', () => {
  for (const mode of ['fresh', 'old', 'blocked', 'still naming', 'replacement']) {
    const raw = live('kimi', 'w4:p10', 'session-one', { agent_status: 'idle', interactive_ready: true,
      completion_seq: 20, state_change_seq: 20 });
    let state = { ...raw, agent_status: mode === 'still naming' ? 'working' : 'idle' };
    let submitted = 0;
    const run = () => submitDispatchedPrompt({ identity: paneIdentity(raw), text: '【分发】任务正文', readAgent: () => state,
      herdr: (...args) => {
        // 投递失败后会读一次子窗屏幕判断任务到底有没有落地；这不算一次投递。
        if (args[1] === 'read') return '【分发】任务正文';
        submitted++;
        assert.equal(args[3], '【分发】任务正文');
        if (mode === 'fresh') state = { ...state, completion_seq: 21, state_change_seq: 21 };
        if (mode === 'replacement') state = live('kimi', 'w4:p10', 'another-id');
        throw Object.assign(Error('fixture rejected wait'), { code: mode === 'blocked' ? 'agent_blocked' : 'agent_prompt_stalled' });
      } });
    if (mode === 'fresh') assert.doesNotThrow(run);
    else assert.throws(run);
    assert.equal(submitted, mode === 'still naming' ? 0 : 1);
  }
});


test('a stall with a proven-undelivered task resends once; an unreadable screen does not', () => {
  for (const mode of ['undelivered', 'already on screen', 'unreadable', 'state moved']) {
    const raw = live('kimi', 'w4:p10', 'session-one', { agent_status: 'idle', interactive_ready: true,
      completion_seq: 20, state_change_seq: 20 });
    let state = { ...raw };
    let submitted = 0;
    const run = () => submitDispatchedPrompt({ identity: paneIdentity(raw), text: '【分发】任务正文：盘点可改项', readAgent: () => state,
      herdr: (...args) => {
        if (args[1] === 'read') {
          if (mode === 'unreadable') throw Error('fixture cannot read pane');
          return mode === 'already on screen' ? '【分发】任务正文：盘点可改项 …' : '仅回复 READY';
        }
        submitted++;
        if (mode === 'state moved') state = { ...state, state_change_seq: 21 };
        if (mode === 'undelivered' && submitted === 2) { state = { ...state, completion_seq: 21 }; return; }
        throw Object.assign(Error('fixture rejected wait'), { code: 'agent_prompt_stalled' });
      } });
    if (mode === 'undelivered') assert.doesNotThrow(run); else assert.throws(run);
    assert.equal(submitted, mode === 'undelivered' ? 2 : 1, mode);
  }
});


test('dispatch CLI dry-run verifies caller and scrubs every supported native identity in the child env', (t) => {
  const root = fs.mkdtempSync(path.join(process.env.HERDWARDEN_FIXTURE_TEMP || os.tmpdir(), 'herdr-dispatch-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const task = path.join(root, '任务.md');
  fs.writeFileSync(task, '# Fixture\n');
  const preload = path.join(root, 'herdr-mock.mjs');
  fs.writeFileSync(preload, [
    "import proc from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const pane = ' + JSON.stringify(live()) + ';',
    'proc.spawnSync = (bin, args) => {',
    '  if (bin !== "mock-herdr") throw Error("unexpected external command");',
    '  const [part, action] = args;',
    '  const result = part === "pane" && ["current", "get"].includes(action) ? { pane }',
    '    : part === "workspace" && action === "list" ? { workspaces: [{label:"fixture", workspace_id:"w4"}] }',
    '    : part === "tab" && action === "list" ? { tabs: [] }',
    '    : part === "pane" && action === "list" ? { panes: [] } : null;',
    '  if (!result) throw Error("unexpected Herdr operation " + args.join(" "));',
    '  return { status: 0, stdout: JSON.stringify({ result }) };',
    '};',
    'syncBuiltinESMExports();',
  ].join('\n'));
  const target = fileURLToPath(new URL('../skills/handoff/scripts/dispatch_window.mjs', import.meta.url));
  const route = { kind: 'claude', accountId: 'team-claude', model: 'sonnet', effort: 'medium' };
  function run(choice, opts = [], extraEnv = {}) {
    const args = ['--import', pathToFileURL(preload).href, target, '--project', 'fixture', '--name', ' 一次双名 ',
      '--task', task, '--cwd', root, '--independent', ...opts];
    return spawnSync(process.execPath, args, {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE,
        ...env, HERDR_BIN_PATH: 'mock-herdr', DISPATCH_MCP_CHOICE: JSON.stringify({ route: choice }), ...extraEnv }, encoding: 'utf8', windowsHide: true, timeout: 5000,
    });
  }
  const claude = run(route, ['--dry-run']);
  assert.equal(claude.status, 0, claude.stderr);
  const plan = JSON.parse(claude.stdout);
  assert.equal(plan.name, '一次双名');
  // Launch args carry only the chosen model/effort; the name goes through startNamedWindow.
  assert.deepEqual(plan.args, ['--model', 'sonnet', '--effort', 'medium']);
  assert.equal(plan.naming, 'startNamedWindow');
  assert.equal(plan.tabArgs.includes('--label'), false);
  assert.match(plan.first, /双命名|标签一致/);
  for (const key of ['DISPATCH_ROLE', 'DISPATCH_TOKEN', 'DISPATCH_RESULT_FILE', 'DISPATCH_MCP_CHOICE', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'KIMI_SESSION_ID']) {
    assert.ok(plan.tabArgs.includes(key + '='), key);
  }
  const codex = run({ kind: 'codex', accountId: 'home', model: 'gpt-6.1-sol', effort: 'high' }, ['--dry-run']);
  assert.equal(codex.status, 0, codex.stderr);
  assert.deepEqual(JSON.parse(codex.stdout).args, ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=high']);
  // 旧登记的子窗、带着别家会话编号的窗口都不能开
  const child = run(route, [], { DISPATCH_ROLE: 'child', DISPATCH_TOKEN: 'inherited', DISPATCH_MCP_RECEIPT: path.join(root, 'receipt.json') });
  assert.equal(child.status, 2, child.stderr);
  assert.match(child.stderr, /派活身份/);
  const dirty = run(route, ['--dry-run'], { CLAUDE_CODE_SESSION_ID: 'inherited' });
  assert.equal(dirty.status, 2, dirty.stderr);
});


test('Claude 交名不靠起名钩子：写下待办，标签照改', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'name-register-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const f = fixture({ caller: live('claude') });
  const file = path.join(home, '.claude', 'window-title-pending', 'session-one.txt');
  const nativeEnv = { ...baseEnv, CLAUDE_CODE_SESSION_ID: 'session-one', HERDR_ENV: '0' };
  const readTitle = () => ({ title: null, pending: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined });
  const r = await nameCurrentWindow(expected, { ...f, home, env: nativeEnv, readTitle, readbackMs: 0,
    identify: () => inspect(f, { env: { ...baseEnv, CLAUDE_CODE_SESSION_ID: 'session-one' } }) });
  assert.deepEqual([r.session.status, r.tab.status], ['pending', 'verified']);
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1, '不留临时文件');
});

// 2026-12-25 14:22 面板 w4:pPF：新面板的 pwsh 还在跑启动配置，Herdr 回 agent_pane_busy，数着次数重试约 8 秒就放弃了。
function busyShell({ readyAt = Infinity, error = null, prompt = 'me  work   in pwsh at 16:46:47', change } = {}) {
  const raw = live('kimi');
  let clock = 0, title = '';
  const starts = [];
  const f = fixture({ caller: raw, previousGet: () => change && clock >= 10_000 ? change(raw) : starts.length ? raw : { ...raw, agent: null, agent_session: null } });
  const launch = () => startNamedWindow({ name: expected, kind: 'kimi', anchor: paneIdentity(raw),
    now: () => clock, wait: async (ms) => { clock += ms; },
    readTitle: () => ({ title }),
    start: () => {
      starts.push(clock);
      if (error) throw Error(`herdr agent start 失败：{"code":"${error}","message":"fixture"}`);
    },
    herdr: (...args) => {
      const [area, op, , text] = args;
      if (area === 'pane' && op === 'read') return clock >= readyAt ? prompt : 'PowerShell 7.5.4';
      if (area === 'pane' && op === 'process-info') return { result: { process_info: { pane_id: raw.pane_id, shell_pid: 10,
        foreground_processes: clock >= readyAt ? [{ pid: 10 }] : [{ pid: 11, name: 'oh-my-posh.exe' }] } } };
      if (area === 'agent' && op === 'get') return { result: { agent: { agent_status: 'idle', interactive_ready: true } } };
      if (area === 'agent' && op === 'prompt') { title = text.slice('/title '.length); return {}; }
      return f.herdr(...args);
    } });
  return { launch, starts, clock: () => clock };
}

test('a new pane whose shell needs 124 seconds is waited for, and started as soon as it is ready', async () => {
  const pane = busyShell({ readyAt: 124_000 });
  assert.equal((await pane.launch()).sessionId, 'session-one');
  assert.deepEqual(pane.starts, [125_000]);
});

test('a shell that never gets ready fails after 180 seconds in plain words', async () => {
  const pane = busyShell();
  await assert.rejects(pane.launch(), /新面板的终端 180 秒还没启动好.*w4:p10.*启动横幅.*oh-my-posh.*未发/);
  assert.deepEqual(pane.starts, []);
  assert.ok(pane.clock() >= 180_000 && pane.clock() < 182_000, String(pane.clock()));
});

test('waiting for the shell stops at once when the pane is gone or replaced', async () => {
  for (const change of [() => { throw Error('pane_not_found'); }, (raw) => ({ ...raw, terminal_id: 'term-other' })]) {
    const pane = busyShell({ change });
    await assert.rejects(pane.launch(), (e) => !/180 秒/.test(e.message));
    assert.ok(pane.clock() <= 11_000, String(pane.clock()));
  }
});

test('a pending launch or same-kind client arriving during shell initialization prevents startup', async () => {
  for (const change of [raw => ({ ...raw, launch_pending: true }), () => live('kimi')]) {
    const pane = busyShell({ change });
    await assert.rejects(pane.launch(), /启动请求待确认|已出现客户端或会话/);
    assert.deepEqual(pane.starts, []);
  }
});

test('any other start error is thrown at once', async () => {
  const pane = busyShell({ readyAt: 0, error: 'agent_kind_unknown' });
  await assert.rejects(pane.launch(), /agent_kind_unknown/);
  assert.equal(pane.starts.length, 1);
});

test('a session ID or native title that lands seconds late is not treated as a failure', async () => {
  for (const late of ['session', 'title']) {
    const raw = live('claude');
    let clock = 0, probed = false;
    const pane = () => (late === 'session' && clock < 12_000 ? { ...raw, agent_session: null } : raw);
    const f = fixture({ caller: raw, label: expected, previousGet: pane });
    const identity = await startNamedWindow({ name: expected, kind: 'claude', anchor: paneIdentity(f.caller), start: null,
      now: () => clock, wait: async (ms) => { clock += ms; },
      readTitle: () => ({ title: late === 'title' && clock < 8000 ? null : expected }),
      herdr: (...args) => {
        const [area, op] = args;
        if (area === 'agent' && op === 'get') return { result: { agent: { ...pane(), agent_status: 'idle', interactive_ready: true } } };
        if (area === 'agent' && op === 'read') return probed ? 'READY' : '';
        if (area === 'agent' && op === 'prompt') { probed = true; return {}; }
        return f.herdr(...args);
      } });
    assert.equal(identity.sessionId, 'session-one', late);
  }
});

test('a prompt is recognised by its ending or by the folder name, not by the startup banner', () => {
  for (const line of ['PS C:\\work>', 'user@host ~/work $', 'me  work   in pwsh at 16:46:47', '❯']) assert.equal(shellPromptShown('PowerShell 7.5.4\n' + line + '\n\n', 'C:\\code\\work'), true, line);
  for (const screen of ['', 'PowerShell 7.5.4', 'Loading personal and system profiles took 6200ms.']) assert.equal(shellPromptShown(screen, 'C:\\code\\work'), false, screen);
});

test('默认就绪探测先快后慢，保留原等待预算',async()=>{
  let ms=0;
  const intervals=[];
  await awaitReadyProbe({graceMs:16000,now:()=>ms,wait:async n=>{intervals.push(n);ms+=n;},check:()=>true});
  assert.deepEqual([...new Set(intervals)],[250,500,1000]);
  assert.equal(ms,16000);
});

test('迟到的原生改名不覆盖续窗标签，交接失败后可以照常同步', async () => {
  const env = { ...baseEnv, CLAUDE_CODE_SESSION_ID: 'session-one' };
  for (const paneCount of [2, 1]) {
    const f = fixture({ caller: live('claude'), paneCount, label: '续2·新名' });
    const identify = () => inspect(f, { env });
    const options = { ...f, env, identify, readTitle: () => ({ title: expected, pending: expected }), acknowledge: () => {} };
    const links = { read: () => ({ from: identify(), closes: true }), busy: () => false };
    assert.equal((await completeClaudePending(expected, { ...options, links })).complete, false);
    assert.ok(noWrites(f.calls));
    assert.equal((await completeClaudePending(expected, options)).complete, paneCount === 1);
    assert.equal(tabRenameOnly(f.calls), paneCount === 1);
  }
});
