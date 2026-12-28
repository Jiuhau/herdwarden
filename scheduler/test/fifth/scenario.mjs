// 在仓库副本里跑：第五家派一个后台任务、读额度、认会话和目录信任，再试它没写的窗口能力。结果打成一行 JSON。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeEnv, until } from '../env.mjs';

const out = {}, said = async (fn) => { try { return { ok: await fn() }; } catch (e) { return { error: e.message }; } };
if (process.argv[2] === 'window') {
  // 总登记由环境变量指到测试那份，窗口这边的模块都按它读
  const { REGISTRY_CWD: dir, NOVA_TEST_HOME: home } = process.env;
  const at = (file) => import('../../../window/' + file);
  const { sessionOwner } = await at('bin/agents-registry.mjs');
  fs.mkdirSync(path.join(home, 'chats'), { recursive: true });
  fs.writeFileSync(path.join(home, 'chats', 'nova-session-1.jsonl'), '{}\n');
  out.owner = sessionOwner('nova', 'nova-session-1')?.account;
  out.stranger = sessionOwner('nova', 'nova-session-2');
  const { carryTrust } = await at('lib/folder-trust.mjs');
  const trust = (extra) => carryTrust({ kind: 'nova', accountId: 'n-one', dir, projects: null, ...extra }).state;
  out.trust = [trust(), trust({ userDirs: [dir] }), trust()];

  const { chooseRoute } = await at('bin/dispatch-launch.mjs');
  const options = [{ client: 'nova', account: 'n-one', available: true, permission: 'auto', models: [{ model: 'nova-1', efforts: ['medium'] }] }];
  out.open = await said(() => chooseRoute('general', { model: 'nova-1', effort: 'medium', difficulty: 'normal' }, { options, now: Date.now() }));
  const { selectHandoffAccount } = await at('skills/handoff/scripts/handoff-pool.mjs');
  const run = () => { throw Error('不该去查额度'); };
  out.handoff = await said(() => selectHandoffAccount('nova', 'general', { sourceAccount: 'n-one', run }));
  out.handoffTo = await said(() => selectHandoffAccount('claude', 'general', { sourceAccount: 'c-one', targetKind: 'nova', run }));
  // 要是没拦住，会往假窗口里投话，keys 里看得到
  const pane = { pane_id: 'w1:p1', tab_id: 'w1:t1', workspace_id: 'w1', terminal_id: 't1', agent: 'nova', agent_status: 'idle', interactive_ready: true, focused: false,
    agent_session: { source: 'herdr:nova', agent: 'nova', kind: 'id', value: 'nova-session-1' } };
  const keys = [];
  const herdr = (...a) => a[1] === 'list' ? { result: { agents: [pane] } } : a[1] === 'get' ? { result: { agent: pane, pane, tab: { label: 'n' } } } : void keys.push(a);
  const { deliver } = await at('bin/notify-window.mjs');
  out.tell = await said(() => deliver({ client: 'nova', sessionId: 'nova-session-1', text: '你好', key: 'k' }, { herdr, root: path.join(dir, 'notify'),
    action: (...a) => keys.push(a), screen: () => '> ', cursor: () => ({}), show: () => true, sleep: async () => {}, ended: () => true,
    links: { find: () => [], busy: () => false } }));
  const { manualActions } = await at('bin/dispatch-manual.mjs');
  const me = { paneId: 'w1:p2', tabId: 'w1:t2', workspaceId: 'w1', terminalId: 't2', client: 'claude', sessionId: 'main-1', verified: true, canDispatch: true };
  out.message = await said(() => manualActions({ context: () => ({ actor: me, herdr, probe: () => 'live' }), map: () => ({ items: [] }), screen: () => '> ' }).tell({ to: 'w1:p1', text: '你好' }));
  const { interrupt } = await at('bin/interrupt.mjs');
  out.stop = await interrupt({ client: 'nova', paneId: 'w1:p1' }, { readAgent: () => ({ ...pane, agent_status: 'working' }), readScreen: () => 'esc to interrupt', sendKeys: (...a) => keys.push(a) });
  const { nameCurrentWindow } = await at('bin/window-naming.mjs');
  out.name = await said(async () => (await nameCurrentWindow('新名字', { herdr: (...a) => a[1] === 'rename' ? (pane.label = a[3]) : { result: { agent: pane, pane, tab: { tab_id: 'w1:t1', label: '新名字' } } },
    identify: () => ({ client: 'nova', sessionId: 'nova-session-1', paneId: 'w1:p1', tabId: 'w1:t1', workspaceId: 'w1', terminalId: 't1', verified: true, herdr: true }) })).session);
  out.keys = keys.length;

  // 只读的几处：窗口写成空对象时答「不知道」，不能抛代码错误
  const native = { ...pane, client: 'nova', sessionId: 'nova-session-1', paneId: 'w1:p1', tabId: 'w1:t1', workspaceId: 'w1', terminalId: 't1' };
  const { userTurnText, captureCursor } = await at('bin/dispatch-native-evidence.mjs');
  const { nativeSessionSettings } = await at('skills/handoff/scripts/session-settings.mjs');
  const { nativeReadback } = await at('bin/window-naming.mjs');
  const { blankSession } = await at('bin/blank-session.mjs');
  const { turnState } = await at('window-state.mjs');
  const { lastEvent } = await at('lib/patrol-records.mjs');
  out.read = await said(() => ({ text: userTurnText('nova', { type: 'user' }), settings: nativeSessionSettings('nova', 'nova-session-1'),
    title: nativeReadback(native).title, blank: blankSession(native, { home }), ended: turnState(native, { type: 'user' }).ended,
    event: lastEvent('nova', 'nova-session-1', path.join(home, 'chats', 'nova-session-1.jsonl')).kind }));
  const { verifyOldInput, lateInput } = await at('skills/handoff/scripts/successor-close.mjs');
  const old = { from: native, cursor: captureCursor(native) };
  out.old = [await said(() => verifyOldInput(old)), await said(() => lateInput(old, () => '> '))];
  // 没写会话变量的，连接只认面板，不能往环境里写一个叫 undefined 的
  out.callers = [];
  for (const file of ['caller.mjs', 'caller-v2.mjs']) {
    const { createCaller } = await at('mcp/window-dispatch/' + file);
    const caller = createCaller({ HERDR_PANE_ID: 'w1:p1' }, { call: (...a) => a[1] === 'process-info' ? { result: { process_info: { shell_pid: 1, foreground_processes: [{ pid: 2 }] } } } : { result: { pane } },
      ancestors: () => new Set([1, 2]), registration: () => null, identify: () => ({ pane: 'w1:p1', client: 'nova', sessionId: 'nova-session-1' }) });
    out.callers.push(await said(async () => { await caller.pin(); return [caller.env.HERDR_PANE_ID, 'undefined' in caller.env]; }));
  }
} else {
  const e = await makeEnv({ tickMs: 400 });
  let s;
  try {
    const home = path.join(e.root, 'home', 'n-one');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify([{ model: 'nova-1', efforts: ['low', 'medium', 'high'] }]));
    fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ five: 70, week: 60, resets: Date.now() + 36e5 }));
    fs.writeFileSync(path.join(home, 'trust.json'), '[]');
    e.registry.clients.push({ id: 'nova', label: 'Nova', capabilities: { dispatch: true, homeEnv: 'NOVA_HOME', herdrSource: 'herdr:nova', efforts: ['low', 'medium', 'high'], effortFlag: true, defaultModel: 'nova-1' }, models: [], modelSource: 'nova-file' });
    const kimi = e.registry.accounts.find((a) => a.id === 'k-one');
    e.registry.accounts.push({ ...kimi, id: 'n-one', client: 'nova', label: 'n-one', command: 'n-one', home, env: { NOVA_HOME: home, FAKE_HOME: home }, quotaSource: 'nova-usage' });
    e.saveRegistry();
    // 额度：由它自己的来源读出来，写进结果文件，派活按这份判断
    const { refreshQuotas } = await import('../../../quota/lib/quota.mjs');
    const { mergeAccounts } = await import('../../../quota/lib/registry.mjs');
    const { dataPaths } = await import('../../../quota/lib/state.mjs');
    const paths = dataPaths({ AI_POOL_DIR: path.join(e.root, 'pool') });
    await refreshQuotas({}, [], { accounts: mergeAccounts([], e.registry).filter((a) => a.tool === 'nova'), paths, checkStatus: () => true });
    e.quota();
    const all = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8'));
    all.accounts['n-one'] = JSON.parse(fs.readFileSync(paths.quotaLatest, 'utf8')).accounts['n-one'];
    fs.writeFileSync(e.settings.quota, JSON.stringify(all));
    out.quota = all.accounts['n-one'].windows.map((w) => w.remainingPercent);

    const { Scheduler } = await import('../../lib/core.mjs');
    const { RecordingNotifier } = await import('../../lib/notify.mjs');
    s = await new Scheduler(e.settings, { notifier: new RecordingNotifier(), quotaConsentRoot: e.root }).start();
    out.option = await until(() => { const o = s.options().find((x) => x.account === 'n-one'); return o?.models?.length && { available: o.available, models: o.models.map((m) => m.model) }; }, 20_000, '名单');
    const { id } = await s.dispatch({ requestId: 'fifth', parent: 'main-1', parentClient: 'claude', name: '第五家', category: 'general', prompt: 'ECHO 你好', cwd: e.work,
      client: 'nova', model: 'nova-1', effort: 'medium', difficulty: 'normal', chosenBy: 'main', reason: '测试' });
    const result = await until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, 30_000, '任务结束');
    out.task = { reason: result.reason, text: result.text, account: s.store.task(id).account };
    out.env = e.calls('n-one').some((c) => c.call === 'start');
    out.problems = (await s.health()).problems ?? [];
    const child = spawnSync(process.execPath, ['--no-warnings', import.meta.filename, 'window'],
      { encoding: 'utf8', env: { ...process.env, AGENTS_REGISTRY_FILE: e.settings.registry, REGISTRY_CWD: e.work, NOVA_TEST_HOME: home }, timeout: 60_000, windowsHide: true });
    try { Object.assign(out, JSON.parse(child.stdout.trim().split('\n').at(-1))); } catch { out.window = child.stdout + child.stderr; }
  } catch (error) { out.error = error.stack; }
  finally { await s?.stop({ force: true }).catch(() => {}); e.clean(); }
}
console.log(JSON.stringify(out));
process.exit(0);
