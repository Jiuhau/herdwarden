import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Rejected } from './accounts.mjs';
import { pickModel } from '../../src/dispatch-board.mjs';
import { Wakeup } from './wakeup.mjs';

function reject(message) { throw new Rejected('CRON', message); }

function field(source, min, max) {
  const values = new Set();
  for (const part of source.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match || (match[4] && match[2] && !match[3])) reject('Cron 格式错误：' + part);
    const start = Number(match[2] ?? min), end = Number(match[3] ?? match[2] ?? max);
    const step = Number(match[4] ?? 1);
    if (start < min || end > max || end < start || step < 1 || step > max - min + 1)
      reject('Cron 范围或步长错误：' + part);
    for (let i = start; i <= end; i += step) values.add(i);
  }
  return values;
}

function parseCron(expr) {
  const parts = typeof expr === 'string' ? expr.trim().split(/\s+/) : [];
  if (parts.length !== 5 || expr.length > 256) reject('Cron 要写五段：分 时 日 月 周');
  const [minutes, hours, days, months, weekdays] = [[0,59],[0,23],[1,31],[1,12],[0,7]]
    .map(([min, max], i) => field(parts[i], min, max));
  if (weekdays.has(7)) weekdays.add(0);
  const both = parts[2].startsWith('*') || parts[4].startsWith('*');
  const dateMatches = (date) => {
    const day = days.has(date.getDate()), week = weekdays.has(date.getDay());
    return months.has(date.getMonth() + 1) && (both ? day && week : day || week);
  };
  return { dateMatches, minutes, hours };
}

// 本机时区，以真实分钟走过夏令时切换，日期不符时直接到次日。跨世纪闰日最多隔八年。
export function nextCron(expr, after) {
  const { dateMatches, minutes, hours } = parseCron(expr);
  const at = new Date((Math.floor(+after / 60000) + 1) * 60000);
  const end = at.getFullYear() + 8;
  while (at.getFullYear() <= end) {
    if (!dateMatches(at)) { at.setHours(24, 0, 0, 0); continue; }
    if (hours.has(at.getHours()) && minutes.has(at.getMinutes())) return +at;
    at.setTime(+at + 60000);
  }
  reject('Cron 没有可执行的日期');
}

export class Schedules {
  busy = new Set();
  constructor(scheduler, wakeOptions) {
    this.s = scheduler;
    this.store = scheduler.store;
    scheduler.store.db.exec('CREATE TABLE IF NOT EXISTS cron(id TEXT PRIMARY KEY, next INTEGER, body TEXT NOT NULL)');
    this.wake = new Wakeup(scheduler, wakeOptions);
  }
  save(row) {
    this.store.run('INSERT OR REPLACE INTO cron VALUES(?,?,?)', row.id, row.enabled ? row.next : null, JSON.stringify(row));
    return row;
  }
  read(id, recover = true) {
    const found = typeof id === 'string' && this.store.get('SELECT body FROM cron WHERE id=?', id);
    if (!found) reject('没有这条定时任务');
    const row = JSON.parse(found.body);
    // 在派活前持久化请求编号。中途重启也能找回已入队的任务，绝不重发。
    if (row.requestId && recover) {
      const task = this.store.get('SELECT id FROM tasks WHERE request_id=?', row.requestId);
      if (task) row.task = task.id;
      if (!this.busy.has(id)) {
        if (row.lastStatus === 'dispatching') row.lastStatus = task ? 'dispatched' : 'interrupted';
        delete row.requestId;
        this.save(row);
      }
    }
    return row;
  }
  command({ action, id, ...input }) {
    if (action === 'list') return this.store.all('SELECT id FROM cron ORDER BY rowid').map(({ id }) => {
      const row = this.read(id);
      const status = row.task && this.s.view(this.store.task(row.task)).status;
      return { ...row, status: status?.code, statusLabel: status?.label };
    });
    const row = action === 'add' ? { id: randomUUID(), enabled: true } : this.read(id);
    if (action === 'run-now') return this.run(row);
    if (this.busy.has(id)) reject('正在派活，请稍后再改');
    if (action === 'remove') { this.store.run('DELETE FROM cron WHERE id=?', id); return { id }; }
    if (action === 'enable' || action === 'disable') row.enabled = action === 'enable';
    else if (action === 'add' || action === 'update') {
      for (const key of ['name', 'expr', 'cwd', 'category', 'difficulty', 'prompt']) {
        if (Object.hasOwn(input, key)) row[key] = input[key];
        if (typeof row[key] !== 'string' || !row[key].trim()) reject('定时任务缺少 ' + key);
      }
      if (!path.isAbsolute(row.cwd)) reject('请填写绝对工作目录');
      if (!['easy', 'normal', 'hard'].includes(row.difficulty)) reject('难度只能选 easy、normal 或 hard');
    } else reject('未知定时操作');
    row.next = nextCron(row.expr, this.s.now());
    return this.save(row);
  }
  async run(row) {
    const { id, name, category, difficulty, cwd, prompt, task } = row;
    const lastAt = this.s.now();
    if (this.busy.has(id) || (task && (this.store.openRun(task) || this.store.lastRun(task)?.retry_at ||
        this.store.queued().some(t => t.id === task) || this.store.takenOver(task)))) {
      return this.save({ ...row, lastAt, lastStatus: 'overlap_skipped' });
    }
    const requestId = 'cron:' + randomUUID(), parent = 'cron-' + id;
    this.save({ ...row, requestId, lastAt, lastStatus: 'dispatching' });
    this.busy.add(id);
    let result, status;
    try {
      const advice = this.s.boardAdvice({ category, difficulty, parent });
      let picked = advice.order[0];
      if (!picked) {
        const full = advice.skipped.find(x => x.full);
        const option = full && this.s.options({ category }).find(o => o.account === full.account);
        if (option) picked = { account: option.account, client: option.client, ...pickModel(option, difficulty) };
      }
      if (!picked) status = 'no_candidate';
      else {
        result = await this.s.dispatch({ requestId, parent, parentName: '定时任务', name, category, difficulty,
          cwd, prompt, ...picked, chosenBy: 'main', reason: '按定时任务类别和难度走派活看板' });
        status = 'dispatched';
      }
    } catch (e) { status = e instanceof Rejected ? e.code : 'dispatch_failed'; }
    finally { this.busy.delete(id); }
    const current = this.read(id, false);
    delete current.requestId;
    const created = result?.id ?? this.store.get('SELECT id FROM tasks WHERE request_id=?', requestId)?.id;
    if (created) { current.task = created; status = 'dispatched'; }
    if (current.lastStatus !== 'overlap_skipped') current.lastStatus = status;
    return this.save(current);
  }
  async tick() {
    const now = this.s.now();
    try { this.wake.tick(); } catch (e) { this.s.fault('检查轻唤醒失败', e); }
    for (const { id } of this.store.all('SELECT id FROM cron WHERE next<=?', now)) {
      if (this.s.closing) break;
      const found = this.store.get('SELECT next FROM cron WHERE id=?', id);
      if (found?.next == null || found.next > now) continue;
      const row = this.read(id);
      row.next = nextCron(row.expr, this.s.now());
      this.save(row);
      await this.run(row);
    }
  }
}
