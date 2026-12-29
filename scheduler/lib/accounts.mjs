// 后台能用哪些账号、各有什么模型。能不能派、挑哪个号的规则在 src/selection.mjs，这里只备齐它要的东西。
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { avoided, chooseAccount, createQuotaBook, judgeAccounts, permitsNeeded, quotaOf } from '../../src/selection.mjs';
import { gradeOf } from '../../src/difficulty.mjs';
import { registry as reg } from './shared.mjs';
import { NATIVE, PYTHON } from './host.mjs';
import { adapters, BUILTIN } from './adapters.mjs';
import { modelReader, agentOf } from '../../src/agents/index.mjs';

export { Rejected } from '../../src/selection.mjs';

const brief = (e) => String(e?.message ?? e).replace(/\s+/g, ' ').trim().slice(0, 160);
// 到点还没结果就算失败，不让一家一直挂在「正在读」
const within = (promise, ms) => { let t; return Promise.race([promise, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${Math.round(ms / 1000)} 秒没读出来`)), ms); })]).finally(() => clearTimeout(t)); };

// 任何一家读不到清单、额度或入口，只影响它自己，原因写在名单的 blocked 里。
export class Accounts {
  #models = new Map(); #reading = new Map(); #good = null;
  registryProblem = null; onModels = null;
  constructor(settings, { now = Date.now, listModels } = {}) {
    this.settings = settings; this.now = now; this.listModels = listModels; this.book = createQuotaBook(settings.quota);
  }

  // 读坏了先用上一份好的，问题记下来由 health 报警
  registry() {
    try {
      const r = reg.loadRegistry(this.settings.registry);
      this.registryProblem = r.degraded ? '总登记读不懂，先用上一份好的：' + brief(r.errors?.[0]) : null;
      return this.#good = r.data;
    } catch (e) {
      if (!this.#good) throw e;
      this.registryProblem = '总登记读不到，先用上一份好的：' + brief(e);
      return this.#good;
    }
  }
  // 能接进后台的账号：有适配件、有入口、登记的内容能用。派活「停用」不卸载：停用只在挑号时拦（options 标「已停用」），
  // 否则切停用再切回来就得等所有在跑任务结束、重开后台才能用（用户 2026-12-19）
  usable(data = this.registry()) {
    return data.accounts.filter((a) => adapters[a.client] && a.launcher && !this.problem(a, data));
  }
  problem(item, data) {
    try {
      if (BUILTIN.includes(item.id)) throw new Error('账号 id 和 Paseo 内置的重名');
      if (!data.clients.some((c) => c.id === item.client)) throw new Error('登记里没有这家 AI 的资料');
      launchCommand(item); reg.accountHome(item, { registry: data });
      return null;
    } catch (e) { return brief(e); }
  }

  models(item, data) {
    const client = data.clients.find((c) => c.id === item.client);
    const hit = this.#models.get(item.id), age = hit ? this.now() - hit.at : Infinity;
    const failed = () => { throw new Error('模型清单读不到：' + hit.error); };
    if (hit?.rows && age < 10 * 60_000) return hit.rows;
    if (hit?.error && age < (this.settings.modelRetryMs ?? 60_000)) failed();
    // 已经在读就等那一次，不再起第二个：多出来的那个失败时没人接
    if (!this.#reading.has(item.id)) {
      const read = this.listModels?.(item, client) ?? readModels(item, client, data, this.settings, this.settings.modelTimeoutMs ?? 30_000);
      if (!(read instanceof Promise)) { this.#models.set(item.id, { at: this.now(), rows: read }); return read; }
      // 要启动客户端才问得到的放后台读，不卡住别的任务；旧清单先顶着
      this.#reading.set(item.id, within(read, (this.settings.modelTimeoutMs ?? 30_000) + 5000)
        .then((rows) => ({ rows }), (e) => ({ error: brief(e) }))
        .then((r) => { this.#models.set(item.id, { at: this.now(), ...r }); this.#reading.delete(item.id); try { this.onModels?.(); } catch {} }));
    }
    if (hit?.rows) return hit.rows;
    if (hit?.error) failed();
    throw Object.assign(new Error('正在读模型清单，几秒后再试'), { pending: true });
  }
  ready = () => Promise.all(this.#reading.values());

  // 整份额度读不到时用上一次读成功的，一次都没读成功过就按读不到处理，照样能派，由 health 报警；只有某家那一行坏了就只停那家
  quotaProblem() { return this.book(this.now()).problem; }
  quota(id, book = this.book(this.now()), client = null) {
    const noQuotaText = client ? agentOf(client).quotaMeta?.noQuotaText : null;
    return quotaOf(book.accounts?.[id], { now: this.now(), staleMs: this.settings.quotaStaleMinutes * 60_000, problem: book.problem, noQuotaText });
  }

  // 可用名单。paused 是运行中暂停派活的账号，refusals 给出同类任务的拒绝记录。
  options({ category, paused = {}, refusals = () => null, outcomes = () => null, unloaded } = {}) {
    const data = this.registry(), book = this.book(this.now()), accounts = data.accounts.filter((a) => adapters[a.client]);
    const rows = judgeAccounts(accounts, { now: this.now(), data: this.settings.data, paused, unloaded, problem: (a) => this.problem(a, data), quota: (id) => this.quota(id, book, accounts.find((a) => a.id === id)?.client), weeklyPerHour: this.settings.quotaWeeklyPerHour });
    return rows.map((row, i) => {
      let models = [], { blocked } = row, pending = false;
      if (!blocked) {
        try { models = this.models(accounts[i], data); } catch (e) { pending = !!e.pending; blocked = /模型清单/.test(e.message) ? e.message : '模型清单读不到：' + brief(e); }
      }
      return { ...row, available: !blocked, blocked, pending, realTested: adapters[row.client].realTested,
        models: models.map((m) => ({ ...m, ...(avoided(row.client, m.model, this.settings.avoidModels) ? { avoid: true } : {}), grade: this.grade(row.client, m.model), refusals: refusals(row.client, m.model, category), outcomes: outcomes(row.client, m.model, category) })) };
    });
  }

  // 型号属于哪一档。整个没配置是 null
  grade(client, model) { return gradeOf(client, model, { tiers: this.settings.modelTiers, old: this.settings.challengeModels }); }

  /** 这次真要用到哪几样单次授权。 */
  permitsNeeded(want, context) { return permitsNeeded((permit) => this.select(want, { ...context, skipAuthorization: permit }), want); }
  // 返回定下来的账号，不能派的退回并附可用名单
  select(want, context = {}) {
    const rows = this.options({ ...context, category: want.category });
    return chooseAccount(context.filterQuota ? context.filterQuota(rows) : rows, want, { permit: context.skipAuthorization, named: context.named, boardNamed: context.boardNamed, prefer: context.prefer, companyFallback: context.companyFallback });
  }
}

function readModels(item, client, data, settings, timeoutMs) {
  if (client.modelSource === 'static') return client.models.map((m) => ({ model: m.id, efforts: [...m.efforts] }));
  const read = modelReader(client.modelSource);
  if (!read) throw new Error('不认识的模型来源：' + client.modelSource);
  // 要启动客户端才问得到的，放进任务外壳里问
  const run = (args) => output(PYTHON, ['-I', '-B', path.join(NATIVE, 'agentjob.py'), settings.instance, settings.data, item.id,
    '--', ...launchCommand(item), ...item.args, ...args], timeoutMs, { ...process.env, ...item.env, AGENT_SCHED_TASK: '' });
  return read({ home: reg.accountHome(item, { registry: data }), client, python: PYTHON, run });
}
// 超时要连同它启动的程序一起收掉，也不等它们松开输出：否则会一直挂着
export function output(file, args, ms, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let out = '';
    const t = setTimeout(() => {
      execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      child.stdout.destroy(); reject(new Error(`${Math.round(ms / 1000)} 秒没读出来`));
    }, ms);
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; }).on('error', () => {});
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

// 唯一正式入口对应的 Windows 启动命令。.cmd 传多行参数会断，Claude 用 .ps1；
// Codex 的 .ps1 最后会转到 npm 的脚本，长连接的标准输入会被攒住，所以用 .cmd。
export function launchCommand(item) {
  const base = path.normalize(item.launcher).replace(/\.(cmd|ps1)$/i, '');
  const ps1 = adapters[item.client].entry === 'ps1', file = base + (ps1 ? '.ps1' : '.cmd');
  if (!fs.existsSync(file)) throw new Error(`${item.id} 的启动入口不存在：${file}`);
  return ps1 ? [pwsh(), '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file] : [file];
}
// 一个会话编号是哪家的，按总登记里各账号的会话记录找，找不到返回 null
export function clientOfSession(id, data) {
  for (const client of Object.keys(adapters)) { try { if (reg.sessionOwner(client, id, { registry: data })) return client; } catch {} }
  return null;
}
// 要给完整路径：后台底座给 AI 进程的 PATH 是缩减过的，只写程序名，装在别处的 PowerShell 7 会找不到
export function pwsh(env = process.env) {
  const local = path.join(env.LOCALAPPDATA ?? '', 'Programs', 'PowerShell', '7', 'pwsh.exe');
  const found = [local, ...(env.PATH ?? env.Path ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, 'pwsh.exe')),
    path.join(env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe')].find((file) => fs.existsSync(file));
  return found ?? 'pwsh.exe';
}
