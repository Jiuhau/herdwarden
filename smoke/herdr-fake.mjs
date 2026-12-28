// 假 Herdr。smoke/blank.mjs 把 node.exe 复制成 herdr.exe，再用 NODE_OPTIONS 预加载本文件：
// 只有进程名是 herdr.exe 时接管，其他进程里什么都不做。状态放在 FAKE_HERDR_STATE 指的文件里。
// 「开出来的窗口」里跑一个真的空转进程，关面板时结束它，关窗前的进程检查看到的是实情。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** 状态文件同时只给一个进程读写：管家会并发调用 herdr，不排队就会互相顶掉对方刚写的内容。 */
export function lockState(file) {
  const lock = file + '.lock', end = Date.now() + 10_000;
  for (;;) {
    try { fs.mkdirSync(lock); break; }
    catch (e) { if (!['EEXIST', 'EPERM'].includes(e.code) || Date.now() > end) throw e; nap(10); }
  }
  return () => fs.rmSync(lock, { recursive: true, force: true });
}

if (path.basename(process.execPath).toLowerCase() === 'herdr.exe') {
  const [first, ...rest] = process.argv.slice(1), args = [path.basename(first ?? ''), ...rest];
  // 状态集成不需要假窗口的状态，走安装向导测试里那一份
  if (args[0] === 'integration') {
    const fake = await import(new URL('./fake-ai.mjs', import.meta.url));
    fake.herdr(args);
    process.exit(0);
  }
  herdr(args);
}

function herdr(args) {
  const file = process.env.FAKE_HERDR_STATE;
  process.on('exit', lockState(file));
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const save = () => { fs.writeFileSync(file + '.tmp', JSON.stringify(state)); fs.renameSync(file + '.tmp', file); };
  const reply = (result) => { save(); process.stdout.write(typeof result === 'string' ? result : JSON.stringify({ result })); process.exit(0); };
  const fail = (code) => { save(); process.stderr.write(JSON.stringify({ error: { code, message: code } })); process.exit(1); };
  const option = (name) => args[args.indexOf(name) + 1];
  const [part, op, id] = args, key = `${part} ${op}`;
  state.calls.push(key);
  const view = (pane) => ({ ...pane, terminal_title_stripped: state.tabs[pane.tab_id]?.label });

  switch (key) {
    case 'notification show': return reply({});
    case 'pane current': return reply({ pane: view(state.panes[process.env.HERDR_PANE_ID]) });
    case 'workspace list': return reply({ workspaces: [{ label: 'fixture', workspace_id: 'w4' }] });
    case 'tab list': return reply({ tabs: Object.values(state.tabs) });
    case 'pane list': return reply({ panes: Object.values(state.panes).map(view) });
    case 'agent list': return reply({ agents: Object.values(state.panes).filter((p) => p.agent) });
    case 'tab create': {
      state.env = Object.fromEntries(args.flatMap((a, i) => (a === '--env' ? [args[i + 1].split(/=(.*)/s).slice(0, 2)] : [])));
      const n = ++state.opened + 1;
      state.tabs[`w4:t${n}`] = { tab_id: `w4:t${n}`, workspace_id: 'w4', number: n, label: String(n), focused: false, pane_count: 1, agent_status: 'idle' };
      state.panes[`w4:p${n}0`] = { pane_id: `w4:p${n}0`, tab_id: `w4:t${n}`, workspace_id: 'w4', terminal_id: `term-${n}`, focused: false };
      return reply({ tab: state.tabs[`w4:t${n}`], root_pane: state.panes[`w4:p${n}0`] });
    }
    case 'tab get': return state.tabs[id] ? reply({ tab: state.tabs[id] }) : fail('tab_not_found');
    case 'tab rename':
      if (!state.tabs[id]) return fail('tab_not_found');
      state.tabs[id].label = args[3];
      return reply({ tab: state.tabs[id] });
    case 'agent start': {
      const pane = state.panes[option('--pane')], session = state.childSession;
      const child = spawn(state.agent, ['-e', 'setInterval(() => {}, 1e6)'], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      state.pids.push(child.pid);
      Object.assign(pane, { pid: child.pid, agent: 'claude', agent_session: { kind: 'id', agent: 'claude', source: 'herdr:claude', value: session },
        agent_status: 'idle', interactive_ready: true, state_change_seq: 5, completion_seq: 1 });
      state.start = args;
      const sessions = path.join(state.claudeHome, 'sessions');
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(path.join(sessions, `${child.pid}.json`), JSON.stringify({ sessionId: session, name: option('-n'), nameSource: 'user' }));
      return reply({});
    }
  }
  const target = key === 'pane process-info' ? option('--pane') : id;
  const pane = state.panes[target];
  if (!pane) return fail('pane_not_found');
  switch (key) {
    case 'pane get': return reply({ pane: view(pane) });
    case 'agent get': return reply({ agent: pane });
    case 'pane read': case 'agent read': {
      const line = '─'.repeat(60);
      return reply(pane.agent ? [line, '❯ ', line, '  auto mode on'].join('\n') : JSON.stringify({ result: { read: { text: 'PS C:\\>' } } }));
    }
    case 'agent prompt':
      state.prompts.push([target, args[3]]);
      if (pane.agent_session) {
        // 和真的客户端一样，收到的话记进会话记录，派窗靠它核实任务送到了
        const projects = path.join(state.claudeHome, 'projects', 'fixture');
        fs.mkdirSync(projects, { recursive: true });
        fs.appendFileSync(path.join(projects, `${pane.agent_session.value}.jsonl`), JSON.stringify({ type: 'user', uuid: `p${state.prompts.length}`,
          timestamp: new Date().toISOString(), sessionId: pane.agent_session.value, message: { role: 'user', content: args[3] } }) + '\n');
      }
      Object.assign(pane, { agent_status: 'working', state_change_seq: (pane.state_change_seq ?? 5) + 1 });
      return reply({});
    case 'pane process-info': return reply({ process_info: { pane_id: target, shell_pid: pane.shell_pid ?? pane.pid,
      foreground_processes: [{ pid: pane.pid, name: 'claude.exe' }] } });
    case 'pane close':
      if (pane.pid) { try { process.kill(pane.pid); } catch {} }
      delete state.tabs[pane.tab_id];
      delete state.panes[target];
      return reply({});
  }
  state.unknown.push(args.join(' '));
  return fail('not_supported');
}
