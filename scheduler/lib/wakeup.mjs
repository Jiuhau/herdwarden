import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { judgeAccounts, Rejected } from '../../src/selection.mjs';
import { adapters } from './adapters.mjs';
import { buildConfig } from './paseo-config.mjs';

const validTime = /^([01]\d|2[0-3]):[0-5]\d$/;
const cooldown = 5 * 3600_000;
const identity = a => createHash('sha256').update(JSON.stringify([a.id, a.client, a.home, a.launcher, a.route, a.env, a.args])).digest('hex');
const pad = n => String(n).padStart(2, '0');
function reject(message) { throw new Rejected('WAKEUP', message); }

// 只经过登记过的账号入口和原有任务外壳。没有任务正文、工具操作或二次发送。
async function probe({ settings, account, data }) {
  const provider = buildConfig(settings, [account], data).agents.providers[account.id];
  const [program, ...args] = provider.command;
  return new Promise((resolve, reject) => {
    const child = spawn(program, [...args, ...adapters[account.client].wakeArgs], {
      cwd: settings.data, windowsHide: true, stdio: 'ignore', timeout: 30000,
      env: { ...process.env, ...provider.env, AGENT_SCHED_TASK: '' }
    });
    child.once('error', reject);
    child.once('exit', code => resolve(code === 0));
  });
}

export class Wakeup {
  active = new Map();
  constructor(s, { execute = probe, lineFor, unloaded } = {}) {
    Object.assign(this, { s, execute, lineFor, unloaded });
    s.store.db.exec('CREATE TABLE IF NOT EXISTS wakeup(id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    for (const { id, body } of s.store.all("SELECT * FROM wakeup WHERE id<>''")) {
      const row = JSON.parse(body);
      if (row.lastStatus === 'sending') this.save(id, { ...row, lastStatus: 'interrupted' });
    }
  }
  read(id) {
    const row = this.s.store.get('SELECT body FROM wakeup WHERE id=?', id);
    return row ? JSON.parse(row.body) : { enabled: false, time: '08:00' };
  }
  save(id, row) {
    this.s.store.run('INSERT OR REPLACE INTO wakeup VALUES(?,?)', id, JSON.stringify(row));
    return row;
  }
  command({ action, account, enabled, time }) {
    if (action === 'global') {
      if (typeof enabled !== 'boolean') reject('请明确选择开关');
      return this.save('', { enabled });
    }
    const accounts = this.s.accounts.registry().accounts;
    if (action === 'list') return { enabled: this.read('').enabled === true, accounts: accounts.flatMap(a => {
      if (!adapters[a.client]?.wakeArgs) return [];
      const row = this.read(a.id);
      return [{ account: a.id, time: row.time, enabled: row.enabled === true && row.key === identity(a),
        lastAt: row.lastAt, lastStatus: row.lastStatus, sentAt: row.sentAt }];
    }) };
    const a = accounts.find(a => a.id === account);
    if (!a || !adapters[a.client]?.wakeArgs) reject('这个账号不支持轻唤醒');
    if (action === 'run-now') return this.run(account);
    if (action === 'time') {
      const row = this.read(account);
      if (typeof time !== 'string' || !validTime.test(time)) reject('请用 HH:mm 填时间');
      this.save(account, { ...row, time });
      return { account, time };
    }
    if (action !== 'set' || typeof enabled !== 'boolean' || typeof time !== 'string' ||
        !validTime.test(time)) reject('请明确选择账号开关并用 HH:mm 填时间');
    if (enabled && this.s.accounts.registryProblem) reject('账号登记读不到，请稍后再试');
    this.save(account, { ...this.read(account), key: identity(a), time, enabled });
    return { account, enabled, time };
  }
  tick() {
    if (this.read('').enabled !== true) return;
    const d = new Date(this.s.now()), time = pad(d.getHours()) + ':' + pad(d.getMinutes());
    for (const { id, body } of this.s.store.all("SELECT * FROM wakeup WHERE id<>''")) {
      const row = JSON.parse(body);
      if (row.enabled !== true || time !== row.time || row.day === d.toDateString()) continue;
      this.save(id, { ...row, day: d.toDateString() });
      this.run(id).catch(e => this.s.fault('轻唤醒失败', e));
    }
  }
  run(id) {
    if (this.active.has(id)) return Promise.resolve({ lastStatus: 'overlap_skipped' });
    const work = Promise.resolve().then(() => this.check(id)).finally(() => this.active.delete(id));
    this.active.set(id, work);
    return work;
  }
  async check(id) {
    const { s } = this, { accounts, settings, store } = s;
    const finish = lastStatus => {
      const lastAt = s.now();
      this.save(id, { ...this.read(id), lastAt, lastStatus });
      return { lastAt, lastStatus };
    };
    const initial = this.read(id);
    const inspect = () => {
      const row = this.read(id);
      if (s.closing || this.read('').enabled !== true || row.enabled !== true || row.time !== initial.time) return 'disabled';
      const now = s.now(), data = accounts.registry(), account = data.accounts.find(a => a.id === id);
      if (!account || accounts.registryProblem || row.key !== identity(account) || !adapters[account.client]?.wakeArgs) return 'account_changed';
      if (row.sentAt != null && now - row.sentAt < cooldown) return 'cooldown';
      const book = accounts.book(now), reading = book.accounts?.[id];
      const [option] = judgeAccounts(data.accounts, { data: settings.data, now, paused: store.paused(), unloaded: this.unloaded,
        problem: a => a === account ? accounts.problem(a, data) : null,
        quota: key => accounts.quota(key, book) }).filter(o => o.account === id);
      if (!option?.available || option.permission !== 'auto' || option.needsCompanyConfirm || option.hint?.skip) return 'unavailable';
      if (book.problem || reading?.status !== 'ok' || !Number.isFinite(reading.observedAt) ||
          reading.observedAt > now || now - reading.observedAt > settings.quotaStaleMinutes * 60000) return 'quota_unknown';
      const windows = reading.windows?.filter(w => w.key === 'five_hour') ?? [];
      if (windows.some(w => w.resetsAt > now)) return 'window_active';
      // 过期的老记录不能证明现在空闲。只认最新读数明确满额、无倒计时的窗口。
      if (windows.length !== 1 || windows[0].state !== 'known' || windows[0].remainingPercent !== 100 ||
          windows[0].resetsAt !== null) return 'quota_unknown';
      if (store.openRuns().some(r => store.task(r.task).account === id) || store.queued().some(t => t.account === id)) return 'busy';
      return { settings, account, data };
    };
    try {
      let state = inspect();
      if (typeof state === 'string') return finish(state);
      const line = this.lineFor(state.account);
      if (line) {
        if (line.down || !await line.peek() || line.down) return finish('line_down');
        state = inspect();
        if (typeof state === 'string') return finish(state);
      }
      // 发送前先留冷却记录，超时、崩溃和不确定结果也不重试。
      this.save(id, { ...this.read(id), lastAt: s.now(), sentAt: s.now(), lastStatus: 'sending' });
      return finish(await this.execute(state) ? 'sent' : 'failed');
    } catch { return finish('failed'); }
  }
}
