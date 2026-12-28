// 唯一持有 JobHost 管道和 Paseo 密码的进程。调度连接断开只撤销控制权。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { Accounts } from './lib/accounts.mjs';
import { manifest, compare } from './lib/manifest.mjs';
import { Engine } from './lib/engine.mjs';
import { PYTHON, NATIVE } from './lib/host.mjs';
import { lock, descriptor, runtimeDir, PROTOCOL } from './lib/runtime-client.mjs';

const s = JSON.parse(process.env.AGENT_SCHED_RUNTIME);
delete process.env.AGENT_SCHED_RUNTIME;
try { process.once('exit', lock(s, 'runtime')); } catch (e) { console.error(e.message); process.exit(3); }
const generation = randomUUID(), token = randomBytes(32).toString('base64url');
const pipe = '\\\\.\\pipe\\agent-runtime-' + s.instance + '-' + randomUUID();
const registry = new Accounts(s), data = registry.registry(), accounts = registry.usable(data);
const loaded = manifest(s, accounts, data);
const engine = new Engine(s, { accounts, data, env: process.env });
const deny = (message, code = 'INVALID') => { throw Object.assign(new Error(message), { code }); };
let owner, db, stopping = false, fault = null;
const writes = new Set();
const send = (c, msg) => {
  if (!c || c.destroyed) return;
  if (c.writableLength > 8e6) return c.destroy();
  c.write(JSON.stringify(msg) + '\n');
};
const idOf = id => {
  if (!/^[a-f0-9-]{36}$/i.test(id)) deny('任务或会话编号不合法');
  return id;
};
const receipt = key => db.prepare('SELECT * FROM commands WHERE key=?').get(key);
async function once(key, args, fn) {
  if (fault) deny(fault, 'UNCERTAIN');
  const hash = createHash('sha256').update(JSON.stringify(args)).digest('hex');
  const old = receipt(key);
  if (old) {
    if (old.hash !== hash) deny('命令编号冲突');
    if (old.state !== 'ok') deny('投递状态待核对', 'UNCERTAIN');
    return;
  }
  db.prepare('INSERT INTO commands VALUES(?,?,?,?,?)').run(key, hash, 'pending', generation, Date.now());
  await fn();
  try { db.prepare("UPDATE commands SET state='ok' WHERE key=?").run(key); }
  catch { deny('底座回执写入失败', 'UNCERTAIN'); }
}

function validate(account) {
  const current = registry.registry();
  const plan = compare(s, loaded, registry.usable(current), current);
  if (registry.registryProblem || plan.bad.length || plan.reasons.length || plan.changed.includes(account))
    deny('入口、线路或运行环境已变，请排空后更新底座', 'INCOMPATIBLE');
}
const ops = {
  ack: (agent, seq) => db.prepare('DELETE FROM history WHERE agent=? AND seq<=?').run(idOf(agent), seq),
  // 对真实服务不暴露任何额度或模型探测接口。线路检查在独立实例里调用。
  ...(s.requireVerified === false && s.daemonPath ? {
    models: id => accounts.some(a => a.id === id) && engine.client.listProviderModels(id),
    usage: () => engine.client.listProviderUsage(),
  } : {}),
  verify: async () => [...(fault ? [fault] : []), ...await engine.verifyRunning()],
  list: () => engine.host.list(),
  taskProcesses: task => engine.host.taskProcesses(idOf(task)),
  killTask: task => engine.host.killTask(idOf(task)),
  alive: procs => engine.host.alive(procs),
  watch: agent => engine.watch(idOf(agent)),
  snapshot: agent => engine.snapshot(idOf(agent)),
  timeline: (agent, options) => engine.timeline(idOf(agent), options),
  events: (agent, after) => db.prepare('SELECT * FROM history WHERE agent=? AND seq>? ORDER BY seq LIMIT 100').all(idOf(agent), after),
  receipt,
  create(spec) {
    const { agentId, taskId, run, account, env } = spec;
    validate(account);
    idOf(agentId); idOf(taskId);
    if (!Number.isSafeInteger(run) || run < 1 || !accounts.some(a => a.id === account) ||
        env?.AGENT_TASK_ID !== taskId || env.AGENT_TASK_HANDOFF !== path.join(s.data, 'handoffs', taskId, run + '.md') ||
        Object.keys(env).some(k => !['AGENT_TASK_ID', 'AGENT_TASK_HANDOFF', 'AGENT_TASK_PARENT'].includes(k))) deny('任务模板或账号不合法');
    return once('create:' + taskId + ':' + run, spec, () => engine.create(spec));
  },
  send(agent, text, behavior, id, account) {
    validate(account);
    return once('send:' + id, [agent, text, behavior], () => engine.send(idOf(agent), text, behavior, id));
  },
  permit: (agent, id, response) => once('permit:' + agent + ':' + id, response, () => engine.permit(idOf(agent), id, response)),
  cancel: (agent, id) => once('cancel:' + id, agent, () => engine.cancel(idOf(agent))),
  reopen: agent => engine.reopen(idOf(agent)),
  async shutdown() {
    if (writes.size) deny('底座还有在途命令', 'BUSY');
    stopping = true;
    await engine.stop();
    setTimeout(() => process.exit(0), 150);
  },
};
async function handle(c, { id, op, args }) {
  if (stopping) deny('底座正在退出', 'STARTING');
  if (op === 'attach') {
    if (args[0] !== token || args[1] !== generation) deny('身份不符', 'AUTH');
    if (owner && !owner.destroyed) deny('已有控制端', 'BUSY');
    if (!engine.up || writes.size) deny('底座尚未就绪', 'STARTING');
    owner = c;
    c.setTimeout(0);
    const identity = Object.fromEntries(accounts.map(a => {
      const env = engine.runtimeConfig.providers[a.id].env;
      return [a.id, env?.CLAUDE_ACCOUNT ?? env?.KIMI_ACCOUNT];
    }));
    return { generation, identity, manifest: loaded, pid: process.pid, version: engine.version, plugins: engine.plugins,
      accounts: accounts.map(a => ({ id: a.id })), host: { pid: engine.host.pid, started: engine.host.started } };
  }
  if (c !== owner || c.destroyed || !Object.hasOwn(ops, op)) deny('未授权操作', 'AUTH');
  const action = ops[op](...args);
  if (!['create', 'send', 'permit', 'cancel', 'reopen', 'killTask'].includes(op)) return action;
  writes.add(action);
  try { return await action; } finally { writes.delete(action); }
}

const server = net.createServer(c => {
  c.on('error', () => {}).on('close', () => { if (owner === c) owner = null; });
  c.setTimeout(5000, () => c.destroy());
  readline.createInterface({ input: c }).on('error', () => {}).on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return c.destroy(); }
    handle(c, msg).then(value => send(c, { id: msg.id, value }),
      e => send(c, { id: msg.id, code: e.code, error: e.message }));
  });
});
engine.on('down', why => { console.error(why); process.exit(1); });
engine.on('stream', (agent, event) => {
  const stream = { ...event, recorded: Date.now() };
  // 只存关键事件的核对字段，完整对话留在 Paseo。
  const { type, recorded, request, requestId, turnId, sessionId, error, diagnostic, reason, cause } = stream;
  if (/^(thread_started|turn_|permission_|gap)/.test(event.type)) {
    try {
      stream.seq = Number(db.prepare('INSERT INTO history(agent,generation,event) VALUES(?,?,?)')
        .run(agent, generation, JSON.stringify({ type, recorded, request, requestId, turnId, sessionId, error, diagnostic, reason, cause })).lastInsertRowid);
    } catch (e) { fault = '底座事件写入失败'; console.error(fault, e.code); }
  }
  send(owner, { agent, stream });
});

try {
  fs.mkdirSync(runtimeDir(s), { recursive: true });
  await new Promise((ok, no) => server.once('error', no).listen(pipe, ok));
  execFileSync(PYTHON, ['-I', '-B', path.join(NATIVE, 'protect.py'), runtimeDir(s), pipe], { windowsHide: true });
  db = new DatabaseSync(path.join(runtimeDir(s), 'journal.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;' +
    'CREATE TABLE IF NOT EXISTS history(seq INTEGER PRIMARY KEY AUTOINCREMENT,agent TEXT,generation TEXT,event TEXT);' +
    'CREATE INDEX IF NOT EXISTS agent_history ON history(agent,seq);' +
    'CREATE TABLE IF NOT EXISTS commands(key TEXT PRIMARY KEY,hash TEXT,state TEXT,generation TEXT,at INTEGER);');
  db.prepare('DELETE FROM commands WHERE at<? AND state=?').run(Date.now() - 30 * 86400000, 'ok');
  db.prepare("DELETE FROM history WHERE json_extract(event,'$.recorded')<?").run(Date.now() - 30 * 86400000);
  await engine.start();
  fs.writeFileSync(descriptor(s) + '.tmp', JSON.stringify({ protocol: PROTOCOL, instance: s.instance, generation, pipe, token }));
  fs.renameSync(descriptor(s) + '.tmp', descriptor(s));
} catch (e) {
  console.error(e.message);
  await engine.stop().catch(() => {});
  process.exit(e.code === 'SELF_CHECK' ? 78 : 1);
}
