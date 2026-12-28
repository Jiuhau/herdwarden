// 执行层：在外壳里起 Paseo 后台、当它唯一的客户端。只转述发生了什么，结论由 core 下。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { JobHost, PYTHON } from './host.mjs';
import { registry } from './shared.mjs';
import { kimiEffortEnv } from './kimi-effort.cjs';
import { BUILTIN, buildConfig, checkInstall, checkLeftover, auditConfig, writeConfig } from './paseo-config.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 继承来的窗口、会话、账号、代理变量一个都不带进后台，账号变量由配置按账号重设
const DROP = /^(HERDR_|DISPATCH_|AI_POOL_|PASEO_|AGENT_SCHED_|AGENT_TASK_|CLAUDE|ANTHROPIC_|CODEX_|OPENAI_|KIMI_|GEMINI_|AGY_|NODE_OPTIONS$|NODE_TEST_)|_PROXY$/i;
export const cleanEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k]) => !DROP.test(k)));

// 后台自己只看得到系统目录和 node：找不到 git，就不会定时 fetch 用户的仓库；找不到任何 AI 程序，就没有绕路启动的可能。
// 完整 PATH 另存一份，由任务外壳在启动 AI 时还回去。
export function daemonEnv(env, extra) {
  const out = cleanEnv(env), key = Object.keys(out).find((k) => k.toUpperCase() === 'PATH') ?? 'Path', real = out[key] ?? '';
  delete out[key];
  const root = out.SystemRoot ?? out.SYSTEMROOT ?? 'C:\\Windows';
  return { ...out, Path: [...(extra ? [extra] : []), root + '\\System32', root, root + '\\System32\\Wbem', root + '\\System32\\WindowsPowerShell\\v1.0'].join(';'), AGENT_SCHED_PATH: real };
}

export class SelfCheckFailed extends Error { constructor(list) { super('启动自检没过，不启动：\n- ' + list.join('\n- ')); this.code = 'SELF_CHECK'; this.list = list; } }

export class Engine extends EventEmitter {
  host = null; client = null; up = false; #stopping = false;
  constructor(settings, { accounts, data, env }) { super(); Object.assign(this, { settings, accounts, data, env }); }

  async start() {
    const s = this.settings;
    this.#stopping = false;
    const bad = [...checkInstall(s), ...checkLeftover(s, this.accounts)];
    const cfg = buildConfig(s, this.accounts, this.data);
    bad.push(...auditConfig(cfg, this.accounts.map((a) => a.id)));
    if (bad.length) throw new SelfCheckFailed(bad);
    writeConfig(s, cfg, this.accounts);
    fs.mkdirSync(path.join(s.data, 'logs'), { recursive: true });

    this.logFile = path.join(s.data, 'logs', 'paseo-output.log');
    // 起之前先换掉攒大的：起来以后要从 logFrom 往后查插件，中途换文件会查漏
    if ((fs.statSync(this.logFile, { throwIfNoEntry: false })?.size ?? 0) > 10 * 1024 * 1024) try { fs.renameSync(this.logFile, this.logFile + '.old'); } catch {}
    this.logFrom = fs.statSync(this.logFile, { throwIfNoEntry: false })?.size ?? 0;
    const password = randomBytes(32).toString('base64url');
    const server = path.join(s.paseoDir, 'node_modules', '@getpaseo', 'server', 'dist', 'server', 'server', 'daemon-worker.js');
    // 直接跑工作进程，不用它自带的守护：守护会在崩溃后自己拉起，而旧的 AI 还活着
    const open = () => JobHost.start({ instance: s.instance, log: this.logFile, cwd: s.paseoHome,
      command: [process.execPath, server],
      env: { ...daemonEnv(this.env, s.daemonPath), PASEO_HOME: s.paseoHome, PASEO_PASSWORD: password, PASEO_LOCAL_MODELS_DIR: path.join(s.data, 'paseo', 'models'), DISABLE_AUTOUPDATER: '1' } });
    // 刚崩过的话，上一个后台可能还在被系统清，等它一会儿
    for (const end = Date.now() + 15_000; ;) { try { this.host = await open(); break; } catch (e) { if (e.code !== 'BUSY' || Date.now() > end) throw e; await sleep(500); } }
    this.host.once('daemon-exit', (code) => this.#down(`后台退出（${code}）`));
    this.host.once('gone', () => this.#down('后台外壳退出'));
    try {
      await this.#connect(password);
      const left = await this.verifyRunning();
      if (left.length) throw new SelfCheckFailed(left);
      this.up = true;
    } catch (e) { await this.stop().catch(() => {}); throw e; }
  }

  async #connect(password) {
    const base = `http://127.0.0.1:${this.settings.paseoPort}`, end = Date.now() + 60_000;
    for (;;) {
      if (!this.host || this.host.exited) throw new Error('Paseo 后台没起来，看 logs/paseo-output.log');
      try { if ((await fetch(base + '/api/health', { signal: AbortSignal.timeout(2000) })).ok) break; } catch {}
      if (Date.now() > end) throw new Error('Paseo 后台 60 秒内没就绪');
      await sleep(150);
    }
    const r = await fetch(base + '/api/status', { headers: { authorization: 'Bearer ' + password } });
    this.version = (await r.json()).version;
    const { DaemonClient } = await import(pathToFileURL(path.join(this.settings.paseoDir, 'node_modules', '@getpaseo', 'client', 'dist', 'daemon-client.js')).href);
    this.client = new DaemonClient({ url: `ws://127.0.0.1:${this.settings.paseoPort}/ws`, password, clientId: 'agent-scheduler', clientType: 'cli' });
    this.client.subscribe((e) => {
      if (e.type === 'agent_update' && e.payload?.kind !== 'remove') this.emit('agent', e.payload?.agent ?? e.payload);
    });
    await this.client.connect();
    await this.client.fetchAgents({ includeBackground: true, subscribe: {} });
  }

  // 起来以后再读一遍真正生效的：版本、开关、启用了哪些账号
  async verifyRunning() {
    const bad = [], known = this.accounts.map((a) => a.id);
    if (this.version !== this.settings.paseoVersion) bad.push(`运行中的版本是 ${this.version}，要求 ${this.settings.paseoVersion}`);
    const { config } = await this.client.getDaemonConfig();
    if (config.usage?.enabled === true || config.daemon?.usage?.enabled === true) bad.push('运行中自带额度查询是开的');
    if (config.pluginsEnabled === true) bad.push('运行中插件是开的');
    if (config.relay?.enabled === true) bad.push('运行中远程中继是开的');
    // 用生效配置核对，不用账号快照：查快照会把每个账号都启动探测一遍
    const providers = config.providers ?? {};
    for (const id of BUILTIN) if (providers[id]?.enabled !== false) bad.push(`运行中内置 ${id} 没有禁用`);
    for (const [id, p] of Object.entries(providers)) if (!BUILTIN.includes(id) && p.enabled !== false && !known.includes(id)) bad.push(`运行中出现登记以外的账号：${id}`);
    for (const id of known) if (!providers[id]) bad.push(`账号 ${id} 没有生效`);
    // 开关管不到自带插件，所以查实际加载了谁。后台要等插件都处理完才接受连接，这时查到的就是全部。
    this.plugins = [...new Set([...(await this.client.getPluginCatalog()).map((p) => p.id), ...(await this.client.listPlugins()).map((p) => p.id)])];
    for (const id of this.plugins) bad.push(`实际加载了插件 ${id}`);
    for (const id of this.#triedPlugins()) if (!this.plugins.includes(id)) bad.push(`试着加载过插件 ${id}，没成功`);
    this.runtimeConfig = config;
    return bad;
  }

  // 加载失败的插件查不到，只在这次启动的日志里有
  #triedPlugins() {
    const fd = fs.openSync(this.logFile, 'r');
    try {
      const b = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - this.logFrom)); fs.readSync(fd, b, 0, b.length, this.logFrom);
      return [...new Set([...b.toString('utf8').matchAll(/"pluginId":"([^"]+)"/g)].map((m) => m[1]))];
    } finally { fs.closeSync(fd); }
  }

  #down(why) {
    if (!this.up) return;
    this.up = false;
    const client = this.client; this.client = null;
    client?.close?.().catch?.(() => {});
    // 后台没了，里面的 AI 可能还在干：先整组清掉，再告诉 core
    const clear = this.host.exited ? Promise.resolve() : this.host.stop().catch(() => {});
    clear.then(() => { if (!this.#stopping) this.emit('down', why); });
  }

  async stop() {
    this.#stopping = true; this.up = false;
    const client = this.client; this.client = null;
    try { await client?.close(); } catch {}
    if (this.host) await this.host.stop();
  }

  subscriptions = new Map();
  async watch(agentId) {
    const old = this.subscriptions.get(agentId);
    if (old) return old.ready;
    const sub = this.client.subscribeAgentTimeline(agentId, m => {
      const e = m.event ?? m.payload?.event;
      if (e) this.emit('stream', agentId, e);
      else {
        if (m.type === 'agent.timeline.error') this.subscriptions.delete(agentId);
        this.emit('stream', agentId, { type: 'gap', cause: m.type });
      }
    });
    this.subscriptions.set(agentId, sub);
    await sub.ready;
  }
  // run 是第几轮：续接会在同一任务下另建会话，编号里要带上，不然会拿回旧的那个
  async create({ taskId, run = 1, env = {}, agentId, account, cwd, model, thinking, mode, prompt, title }) {
    const selected = this.accounts.find(a => a.id === account);
    if (selected?.client === 'kimi' && thinking) {
      const home = registry.accountHome(selected, { registry: this.data });
      env = { ...env, ...kimiEffortEnv(home, model, thinking, PYTHON) };
      thinking = null; // Kimi ACP uses the process environment, not a Paseo thinking option.
    }
    // 先建好工作区再派：让它顺手建的话，会另开一个 AI 会话去生成标题和分支名，白花额度
    const { workspace } = await this.client.createWorkspace({ source: { kind: 'directory', path: cwd }, title, background: true, idempotencyKey: 'ws-' + taskId });
    const agent = await this.client.createAgent({ agentId, workspaceId: workspace.id, background: true, title, env: { AGENT_SCHED_TASK: taskId, ...env }, labels: { task: taskId }, idempotencyKey: `task-${taskId}-${run}`,
      config: { provider: account, cwd, model, ...(mode ? { modeId: mode } : {}), ...(thinking ? { thinkingOptionId: thinking } : {}) },
      initialPrompt: prompt, cwd });
    await this.watch(agentId).catch(() => this.emit('stream', agentId, { type: 'gap' }));
    return agent;
  }
  send = async (agentId, text, behavior, messageId) => this.client.sendAgentMessage(agentId, text, { activeTurnBehavior: behavior, messageId });
  cancel = async (agentId) => this.client.cancelAgent(agentId);
  // 按原会话重开一次：有的客户端的会话进程一退，底座就把这个会话记成已退出，再发话一律被拒
  reopen = async (agentId) => this.client.refreshAgent(agentId);
  snapshot = async (agentId) => (await this.client.fetchAgent({ agentId }))?.agent ?? null;
  timeline = async (agentId, options) => this.client.fetchAgentTimeline(agentId, options);
  permit = async (agentId, requestId, response) => this.client.respondToPermission(agentId, requestId, response);
}
