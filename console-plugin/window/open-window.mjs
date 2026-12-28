#!/usr/bin/env node
// 开一个 Herdr 窗口，让选中的 AI 去办一件事。只给中控台用：标准输入收 { account, name, text, cwd }，输出 { paneId } 或 { error, paneId }。
// 起名、核对身份和投递都用派活那套公共代码，四家客户端的坑都在那边处理，这里不另写。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fromManager, managerDir, sharedFile } from '../app/settings.mjs';

// 新窗口不能带着别的会话或派活身份启动。
const CLEAR = ['DISPATCH_ROLE', 'DISPATCH_MAIN', 'DISPATCH_MAIN_PANE', 'DISPATCH_TOKEN', 'DISPATCH_RESULT_FILE', 'DISPATCH_LEDGER', 'DISPATCH_REPORTS',
  'AGENT_TASK_ID', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CLAUDE_PID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN', 'KIMI_SESSION_ID', 'KIMI_CODE_SESSION_ID',
  'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY']; // 带着 SSH 变量时 agy 改读文件凭证，会显示没登录

// 工作区：和工作目录同名的优先，其次是用户正看着的，再次第一个。
export function pickWorkspace(list, cwd) {
  const label = path.basename(cwd).toLowerCase();
  const hit = list.find((w) => String(w.label).toLowerCase() === label) ?? list.find((w) => w.focused) ?? list[0];
  if (!hit) throw Error('Herdr 里没有工作区');
  return hit.workspace_id;
}

export async function openWindow({ account, name, text, cwd }, deps) {
  const { herdr, accountOf, accountEnv, getHerdrPane, startNamedWindow, submitDispatchedPrompt, agyArgs, trust } = deps;
  const item = accountOf(account);
  if (!item?.launcher) throw Error('这个号没有启动入口，换一个');
  const args = item.client === 'agy' ? agyArgs(item) : item.args; // 要联网查，查不到就不开窗
  trust(item, cwd);
  const own = accountEnv(account);
  const env = { ...Object.fromEntries(CLEAR.map((k) => [k, ''])), ...own, AI_POOL_ACCOUNT: account };
  const workspace = pickWorkspace(herdr('workspace', 'list').result.workspaces, cwd);
  const pane = herdr('tab', 'create', '--workspace', workspace, '--cwd', cwd, '--no-focus',
    ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`])).result.root_pane.pane_id;
  try {
    const anchor = getHerdrPane(pane, { herdr });
    if (!anchor || anchor.workspaceId !== workspace) throw Error('新窗口没核对上');
    const identity = await startNamedWindow({ name, kind: item.client, anchor, herdr, env: { ...process.env, ...own },
      start: (native) => herdr('agent', 'start', `add-${Date.now().toString(36)}`, '--kind', item.client, '--pane', pane, '--timeout', '120000', '--', ...native, ...args) });
    submitDispatchedPrompt({ identity, herdr, text, readAgent: () => herdr('agent', 'get', pane)?.result?.agent });
    return { paneId: pane };
  } catch (e) {
    throw Object.assign(e, { paneId: pane }); // 窗口留着，让用户看得到停在哪
  }
}

async function main() {
  const manager = managerDir();
  const { agents } = (await fromManager(manager, 'src/config.mjs')).places();
  const load = (file) => import(pathToFileURL(sharedFile(agents, manager, file)));
  const [registry, identity, naming, claude, agy] = await Promise.all(['bin/agents-registry.mjs', 'bin/window-identity.mjs', 'bin/window-naming.mjs',
    'bin/claude-accounts.mjs', 'skills/handoff/scripts/agy_model.mjs'].map(load));
  const herdr = (...args) => {
    const r = spawnSync(process.env.HERDR_BIN_PATH, args, { encoding: 'utf8', windowsHide: true, timeout: 130_000 });
    const out = (r.stdout || '').trim();
    if (r.error || r.status !== 0) throw Error(`Herdr 没做成：${(r.stderr || out || r.error?.message || '没有回应').trim().slice(0, 300)}`);
    try { return JSON.parse(out); } catch { return out; }
  };
  try {
    const done = await openWindow(JSON.parse(fs.readFileSync(0, 'utf8')), {
      herdr, accountOf: (id) => registry.account(id), accountEnv: (id) => registry.accountEnv(id), getHerdrPane: identity.getHerdrPane,
      startNamedWindow: naming.startNamedWindow, submitDispatchedPrompt: naming.submitDispatchedPrompt,
      agyArgs: (item) => [...item.args, ...agy.resolveAgyModel(null, 'high', { accountArgs: item.args }).args],
      trust: (item, cwd) => { if (item.client === 'claude') claude.ensureClaudeTrust(cwd, registry.accountHome(item.id)); },
    });
    console.log(JSON.stringify(done));
  } catch (e) {
    console.log(JSON.stringify({ error: String(e.message).slice(0, 400), paneId: e.paneId ?? null }));
  }
}
if (import.meta.main) await main();
