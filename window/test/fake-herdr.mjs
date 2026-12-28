// window-flow 测试的预加载：Herdr、号池、进程清单全是假的，状态在 FLOW_ROOT/state.json。没准备的命令直接报错。
import fs from 'node:fs';
import path from 'node:path';
import proc from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const { FLOW_ROOT: root, FLOW_CLAUDE: claude, FLOW_KID: kid } = process.env;
const file = path.join(root, 'state.json');
const load = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (s) => fs.writeFileSync(file, JSON.stringify(s));
const append = fs.appendFileSync; // 写死的交接日志不往正式位置写
fs.appendFileSync = (f, ...rest) => append(String(f).endsWith('auto-handoff.log') ? path.join(root, 'log.txt') : f, ...rest);

const ok = (value) => ({ status: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
const result = (value) => ok({ result: value });
const fail = (code) => ({ status: 1, stdout: '', stderr: JSON.stringify({ error: { code, message: code } }) });
const option = (args, name) => args[args.indexOf(name) + 1];

function herdr(args) {
  const s = load(), [part, op, id] = args, key = `${part} ${op}`;
  s.calls.push(key);
  save(s);
  const view = (p) => ({ ...p, terminal_title_stripped: s.tabs[p.tab_id].label });
  switch (key) {
    case 'pane current': return result({ pane: view(s.panes[process.env.HERDR_PANE_ID]) });
    case 'workspace list': return result({ workspaces: [{ label: 'fixture', workspace_id: 'w4' }] });
    case 'tab list': return result({ tabs: Object.values(s.tabs) });
    case 'pane list': return result({ panes: Object.values(s.panes).map(view) });
    case 'agent list': return result({ agents: Object.values(s.panes).filter((p) => p.agent) });
    case 'notification show': return result({});
    case 'tab create':
      s.env = Object.fromEntries(args.flatMap((a, i) => (a === '--env' ? [args[i + 1].split(/=(.*)/s).slice(0, 2)] : [])));
      s.tabs['w4:t2'] = { tab_id: 'w4:t2', workspace_id: 'w4', number: 2, label: '2', focused: false, pane_count: 1, agent_status: 'idle' };
      s.panes['w4:p20'] = { pane_id: 'w4:p20', tab_id: 'w4:t2', workspace_id: 'w4', terminal_id: 'term-kid', focused: false };
      save(s);
      return result({ tab: s.tabs['w4:t2'], root_pane: s.panes['w4:p20'] });
    case 'tab get': return s.tabs[id] ? result({ tab: s.tabs[id] }) : fail('tab_not_found');
    case 'tab rename':
      s.tabs[id].label = args[3];
      save(s);
      return result({ tab: s.tabs[id] });
    case 'agent start':
      if (option(args, '--kind') === 'agy') {
        Object.assign(s.panes[option(args, '--pane')], { agent: 'agy', agent_session: { kind: 'id', agent: 'agy', source: 'herdr:antigravity_cli', value: kid },
          agent_status: 'idle', interactive_ready: true, state_change_seq: 5, completion_seq: 1 });
        s.start = args;
        save(s);
        return result({});
      }
      Object.assign(s.panes[option(args, '--pane')], { agent: 'claude', agent_session: { kind: 'id', agent: 'claude', source: 'herdr:claude', value: kid },
        agent_status: 'idle', interactive_ready: true, state_change_seq: 5, completion_seq: 1 });
      s.start = args;
      s.blocked = Number(process.env.FLOW_BLOCK || 0);
      save(s);
      fs.mkdirSync(path.join(claude, 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(claude, 'sessions', '1.json'), JSON.stringify({ sessionId: kid, name: option(args, '-n'), nameSource: 'user' }));
      return s.blocked ? { status: 1, stdout: '', stderr: JSON.stringify({ error: { code: 'agent_not_ready', message: 'agent w4:p20 is blocked during startup' } }) } : result({});
    case 'agent prompt':
      s.prompts.push([id, args[3]]);
      // agy 靠首轮命名提示自己改名：读回文件和状态快照在这时出现，做完回到空闲。
      if (s.panes[id].agent === 'agy' && !s.named) {
        s.named = true;
        s.tabs['w4:t2'].label = '试窗';
        const home = path.join(process.env.FLOW_AGY_HOME, 'antigravity-cli');
        for (const dir of ['annotations', 'cache']) fs.mkdirSync(path.join(home, dir), { recursive: true });
        fs.writeFileSync(path.join(home, 'annotations', kid + '.pbtxt'), `title: ${JSON.stringify('试窗')}\n`);
        fs.writeFileSync(path.join(home, 'cache', `ctx-${kid}.json`), JSON.stringify({ conversationId: kid, ...JSON.parse(process.env.FLOW_AGY_OBSERVED) }));
      } else Object.assign(s.panes[id], { agent_status: 'working', state_change_seq: 6 });
      save(s);
      return result({});
    case 'pane process-info': return result({ process_info: { pane_id: option(args, '--pane'), shell_pid: 100, foreground_processes: s.panes[option(args, '--pane')]?.agent ? [{ pid: 200, name: 'claude.exe' }] : [{ pid: 100, name: 'pwsh.exe' }] } });
    case 'pane close':
      delete s.tabs[s.panes[id].tab_id];
      delete s.panes[id];
      save(s);
      return result({});
  }
  if (!s.panes[id]) return fail('pane_not_found');
  const line = '─'.repeat(60);
  switch (key) {
    case 'pane get': return result({ pane: view(s.panes[id]) });
    case 'agent get': return result({ agent: s.panes[id] });
    case 'pane read': case 'agent read':
      if (s.blocked > 0 && s.panes[id].agent) {
        s.blocked--;
        save(s);
        return ok('Quick safety check: is this a project you created or one you trust?\n❯ 1. Yes, I trust this folder\n  2. No, exit');
      }
      return s.panes[id].agent ? ok([line, '❯ ', line, '  auto mode on'].join('\n')) : result({ read: { text: 'PS X:/fixture>' } });
  }
  throw new Error('没准备的 Herdr 命令 ' + args.join(' '));
}

const real = proc.spawnSync;
proc.spawnSync = (bin, args, options) => {
  if (bin === process.execPath && !/ai-pool\.mjs$/.test(args[0])) return real(bin, args, options);
  if (bin === 'fake-herdr') return herdr(args);
  if (/powershell/i.test(bin)) {
    return ok([{ ProcessId: 100, ParentProcessId: 1, Name: 'pwsh.exe', CommandLine: 'pwsh', CreationDate: '/Date(1000)/' },
      { ProcessId: 200, ParentProcessId: 100, Name: 'claude.exe', CommandLine: 'claude', CreationDate: '/Date(2000)/' }]);
  }
  if (args.at(-1) === 'models') {
    const s = load();
    s.listed = (s.listed || 0) + 1;
    save(s);
    return ok(process.env.FLOW_AGY_MODELS);
  }
  if (args.includes('quota')) return ok([]); // 现刷一遍，读数看 AI_POOL_DIR 里的结果文件
  if (args.includes('record')) return ok('{}');
  throw new Error('没准备的程序 ' + bin + ' ' + args.join(' '));
};
syncBuiltinESMExports();
