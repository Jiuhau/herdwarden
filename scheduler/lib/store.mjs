// 记账库：只存发生过的事实。显示状态由 statusOf 现算，库里没有「在干」这种字段。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS tasks(
  id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, request_hash TEXT NOT NULL, parent TEXT NOT NULL, parent_name TEXT,
  name TEXT NOT NULL, category TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT NOT NULL, paths TEXT NOT NULL,
  client TEXT NOT NULL, account TEXT NOT NULL, model TEXT NOT NULL, effort TEXT, route TEXT,
  chosen_by TEXT NOT NULL, reason TEXT NOT NULL, user_quote TEXT, pick_how TEXT, retry_of TEXT, agent_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), n INTEGER NOT NULL, started_at INTEGER NOT NULL,
  ended_at INTEGER, end_reason TEXT, result TEXT, detail TEXT, UNIQUE(task,n));
CREATE UNIQUE INDEX IF NOT EXISTS one_open_run ON runs(task) WHERE ended_at IS NULL;
CREATE TABLE IF NOT EXISTS sessions(task TEXT PRIMARY KEY REFERENCES tasks(id), session_id TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS processes(task TEXT NOT NULL, pid INTEGER NOT NULL, started_at TEXT NOT NULL, role TEXT NOT NULL, image TEXT, at INTEGER NOT NULL, PRIMARY KEY(pid,started_at));
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, task TEXT NOT NULL, request_id TEXT UNIQUE NOT NULL, text TEXT NOT NULL, wanted TEXT, effective TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS permissions(id TEXT PRIMARY KEY, task TEXT NOT NULL, run INTEGER, kind TEXT, title TEXT, detail TEXT, at INTEGER NOT NULL, resolved_at INTEGER, decision TEXT);
CREATE TABLE IF NOT EXISTS inbox(id INTEGER PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), run INTEGER, kind TEXT NOT NULL, summary TEXT NOT NULL, at INTEGER NOT NULL, read_at INTEGER, for_user INTEGER NOT NULL DEFAULT 0, notified TEXT);
CREATE TABLE IF NOT EXISTS refusals(id INTEGER PRIMARY KEY, task TEXT, at INTEGER NOT NULL, client TEXT NOT NULL, model TEXT NOT NULL, account TEXT, category TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]', scope TEXT NOT NULL, part TEXT, reason TEXT NOT NULL, done_by TEXT, route TEXT, prompt_added INTEGER, source TEXT NOT NULL, void_reason TEXT, external_id TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS outcomes(task TEXT PRIMARY KEY, verdict TEXT, cause TEXT, detail TEXT, done_client TEXT, done_model TEXT, done_effort TEXT,
  source TEXT NOT NULL, evidence TEXT, void_reason TEXT, at INTEGER NOT NULL, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS old_tasks(external_id TEXT PRIMARY KEY, at INTEGER NOT NULL, client TEXT NOT NULL, model TEXT NOT NULL, category TEXT NOT NULL, name TEXT, session_id TEXT);
CREATE TABLE IF NOT EXISTS activity(task TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS probe(id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pauses(account TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, task TEXT, at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT);
CREATE INDEX IF NOT EXISTS events_task ON events(task,seq);`;

// 后来加的列：老库打开时补上
const PENDING_REVIEW = "cross_review IS NOT NULL AND json_extract(cross_review,'$.stage') IN ('reviewing','fixing')";
const ADDED = [
  ['tasks', 'cross_review TEXT'], ['tasks', 'review_of TEXT'],
  ...['generation TEXT','agent TEXT','session TEXT','phase TEXT','message_id TEXT','turn TEXT','cursor TEXT',
    'seq INTEGER DEFAULT 0','terminal TEXT','background TEXT','retry_at INTEGER','retry INTEGER DEFAULT 0','prompt TEXT','stopping TEXT'].map(col => ['runs', col]),
  ['permissions','agent TEXT'], ['inbox','permission_id TEXT'], ['inbox','user_tries INTEGER DEFAULT 0'], ['inbox','user_next INTEGER'],
  ['messages','merging TEXT'], ['messages','run INTEGER'], ['messages',"state TEXT DEFAULT 'ok'"],
  ['tasks', 'parent_client TEXT'], ['tasks', "devices TEXT NOT NULL DEFAULT '[]'"], ['tasks', 'handoff TEXT'], ['tasks', 'difficulty TEXT'],
  // 插话：交给底座时用的编号、第几次交、没送到的原因、从哪一刻起说不准送没送到；轮次：从哪一刻起核不准、为什么
  ['messages', 'sent_as TEXT'], ['messages', 'tries INTEGER NOT NULL DEFAULT 1'], ['messages', 'detail TEXT'], ['messages', 'unsure_at INTEGER'], ['runs', 'unverified_at INTEGER'], ['runs', 'doubt TEXT'],
  ['inbox', 'tries INTEGER NOT NULL DEFAULT 0'], ['inbox', 'next_at INTEGER'], ['inbox', 'user_notified INTEGER'], ['refusals', 'origin TEXT'], ['pauses', 'auto INTEGER NOT NULL DEFAULT 0']];

export const REASON = { continued: '续接', done: '做完', stopped: '被停', refused: '拒绝', quota: '没额度', crashed: '崩溃', permission: '需要授权', unclear: '结果不明', failed: '出错', line: '线路没就绪' };

// 排队的事由：等线路、等着续接；开跑或撤掉就不算了
const WAITS = ['line-wait', 'continue-wait', 'run-started', 'cancelled'];
const DOUBT_SHOWN_MS = 30_000; // 核对偶尔失手一次不改状态，连着这么久才显示

export class Store {
  constructor(file, { now = Date.now } = {}) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file); this.now = now; this.file = file;
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='runs'").get() &&
        !this.db.prepare('PRAGMA table_info(runs)').all().some(c => c.name === 'generation')) {
      // VACUUM INTO 同时包含已提交的 WAL，失败时绝不开始迁移。
      this.db.prepare('VACUUM INTO ?').run(file + '.before-runtime-' + Date.now());
    }
    this.db.exec(SCHEMA);
    this.db.exec('CREATE TABLE IF NOT EXISTS alerts(key TEXT PRIMARY KEY,text TEXT,tries INTEGER,next INTEGER)');
    this.cache = new Map();
    this.tx(() => {
      for (const [table, col] of ADDED) if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col.split(' ')[0])) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
      this.db.exec('CREATE INDEX IF NOT EXISTS pending_reviews ON tasks(id) WHERE ' + PENDING_REVIEW);
    });
  }
  close() { this.db.close(); }
  // 整库另存一份（含已提交的 WAL）。大批改记录前用
  backup(why) { const to = `${this.file}.before-${why}-${Date.now()}`; this.db.prepare('VACUUM INTO ?').run(to); return to; }
  // 记账库还能不能写。返回 null 是好的；被别的程序临时占着不算坏。
  probe() {
    try {
      if (this.db.isTransaction) throw new Error('有一笔没收尾的写入');
      this.run('INSERT OR REPLACE INTO probe(id,at) VALUES(1,?)', this.now()); return null;
    } catch (e) { return e.errcode === 5 || e.errcode === 6 ? null : e.message; }
  }
  #q(sql) { let s = this.cache.get(sql); if (!s) this.cache.set(sql, s = this.db.prepare(sql)); return s; }
  get = (sql, ...a) => this.#q(sql).get(...a);
  all = (sql, ...a) => this.#q(sql).all(...a);
  run = (sql, ...a) => this.#q(sql).run(...a);
  insert(table, row) {
    const keys = Object.keys(row);
    return Number(this.run(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`, ...Object.values(row).map((v) => v === undefined ? null : typeof v === 'boolean' ? Number(v) : v)).lastInsertRowid);
  }
  tx(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }

  event(task, kind, data) { const seq = this.insert('events', { task, at: this.now(), kind, data: data === undefined ? null : JSON.stringify(data) }); try { this.onEvent?.({ seq, task, kind }); } catch {} return seq; }
  task = (id) => this.get('SELECT * FROM tasks WHERE id=?', id);
  openRun = (task) => this.get('SELECT * FROM runs WHERE task=? AND ended_at IS NULL', task);
  lastRun = (task) => this.get('SELECT * FROM runs WHERE task=? ORDER BY n DESC LIMIT 1', task);
  pendingReviews = () => this.all('SELECT id FROM tasks WHERE ' + PENDING_REVIEW);
  openRuns = () => this.all('SELECT * FROM runs WHERE ended_at IS NULL');
  handoffs = (task) => this.get("SELECT COUNT(*) n FROM runs WHERE task=? AND end_reason='continued'", task).n;
  session = (task) => this.get('SELECT session_id FROM sessions WHERE task=?', task)?.session_id ?? null;
  lastEvent = (task, ...kinds) => this.get(`SELECT * FROM events WHERE task=? AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY seq DESC LIMIT 1`, task, ...kinds);
  // 还没开过跑、也没在排队时被取消的；加上被线路挡回来、或等着续接的
  queued = () => this.all(`SELECT t.* FROM tasks t WHERE (NOT EXISTS(SELECT 1 FROM runs r WHERE r.task=t.id) AND NOT EXISTS(SELECT 1 FROM events e WHERE e.task=t.id AND e.kind='cancelled'))
    OR (SELECT e.kind FROM events e WHERE e.task=t.id AND e.kind IN (${WAITS.map((k) => `'${k}'`).join(',')}) ORDER BY e.seq DESC LIMIT 1) IN ('line-wait','continue-wait') ORDER BY t.created_at,t.rowid`);
  // 等线路：看最近一次是开始等、开跑还是被撤
  lineWaiting = (task) => this.lastEvent(task, ...WAITS)?.kind === 'line-wait';
  // 续接文件写好了、新会话暂时开不了：返回 { n, why }，不在等就是 null
  continueWaiting(task) { const e = this.lastEvent(task, ...WAITS); return e?.kind === 'continue-wait' ? JSON.parse(e.data) : null; }
  // 要收尾、进程却清不掉的一轮：返回当时定下的结论，不是就是 null
  stuck(run) { const e = this.lastEvent(run.task, 'cleanup-stuck'), data = e && JSON.parse(e.data); return data?.run === run.id ? data : null; }
  // 最近一次开跑之前在等什么
  waitBefore = (task) => this.get(`SELECT kind,data FROM events WHERE task=? AND kind IN (${WAITS.map((k) => `'${k}'`).join(',')}) AND seq<(SELECT MAX(seq) FROM events WHERE task=? AND kind='run-started') ORDER BY seq DESC LIMIT 1`, task, task);
  // 这一段连续等待从哪一刻起、提醒过没有。中间有一轮真跑起来过或被撤，就重新算
  lineSince(task) {
    const from = this.get("SELECT COALESCE(MAX(seq),0) n FROM events WHERE task=? AND (kind='cancelled' OR (kind='run-ended' AND json_extract(data,'$.reason')!='line'))", task).n;
    const r = this.get("SELECT MIN(at) since, MAX(kind='line-alert') alerted FROM events WHERE task=? AND seq>? AND kind IN ('line-wait','line-alert')", task, from);
    return { since: r.since, alerted: !!r.alerted };
  }
  pendingPermissions = (task) => this.all('SELECT * FROM permissions WHERE task=? AND resolved_at IS NULL', task);
  paused = () => Object.fromEntries(this.all('SELECT account,reason FROM pauses').map((r) => [r.account, r.reason]));
  held = () => new Set(this.all('SELECT account FROM pauses WHERE auto=0').map((r) => r.account)); // 人暂停的
  takenOver(task) { return this.lastEvent(task, 'takeover', 'takeover-released')?.kind === 'takeover'; }

  touch(task) { this.run('INSERT INTO activity(task,at) VALUES(?,?) ON CONFLICT(task) DO UPDATE SET at=excluded.at', task, this.now()); }
  startRun(task, info = {}) {
    const n = (this.lastRun(task)?.n ?? 0) + 1;
    const id = this.insert('runs', { task, n, started_at: this.now(), agent: this.task(task).agent_id, phase: 'prepared', ...info });
    this.event(task, 'run-started', { n });
    return this.get('SELECT * FROM runs WHERE id=?', id);
  }
  // 只有第一次写得进去，后到的结论不覆盖
  endRun(run, reason, { result = null, detail = null } = {}) {
    const done = this.run('UPDATE runs SET ended_at=?,end_reason=?,result=?,detail=? WHERE id=? AND ended_at IS NULL', this.now(), reason, result, detail, run.id).changes === 1;
    if (done) this.event(run.task, 'run-ended', { n: run.n, reason });
    return done;
  }

  // 底座明确没收、什么都没发生的一轮：当它没开过
  dropRun(run, why, more = {}) {
    if (!this.run('DELETE FROM runs WHERE id=? AND ended_at IS NULL', run.id).changes) return false;
    // 编号会给后来的轮次再用，别让旧记录指到别人头上
    for (const table of ['messages', 'inbox', 'permissions']) this.run(`UPDATE ${table} SET run=NULL WHERE run=?`, run.id);
    this.event(run.task, 'run-dropped', { n: run.n, why, ...more });
    return true;
  }

  refusalStats({ category, client, model } = {}, matches = null) {
    const where = [], args = [];
    for (const [k, v] of Object.entries({ category: matches ? null : category, client, model })) if (v) { where.push(`${k}=?`); args.push(v); }
    const w = where.length ? ' WHERE ' + where.join(' AND ') : '', and = w ? w + ' AND' : ' WHERE';
    const grouped = (sql) => this.all(sql, ...args)
      .filter((r) => !matches || matches(r.category))
      .map((r) => matches ? { ...r, category } : r);
    const rows = new Map(), key = (r) => JSON.stringify([r.client, r.model, r.category]);
    const row = (r) => { if (!rows.has(key(r))) rows.set(key(r), { client: r.client, model: r.model, category: r.category, dispatched: 0, refused: 0, partial: 0, inWindow: 0 }); return rows.get(key(r)); };
    for (const r of grouped(`SELECT client,model,category,COUNT(*) n FROM tasks${and} id IN (SELECT task FROM runs WHERE end_reason IS NOT 'line') GROUP BY 1,2,3`)) row(r).dispatched += r.n;
    for (const r of grouped(`SELECT client,model,category,COUNT(*) n FROM old_tasks${w} GROUP BY 1,2,3`)) row(r).dispatched += r.n; // 旧系统派的
    // origin=window 是用户直接聊的窗口里拒绝的，不是派出去的活，单独数，不进比例
    for (const r of grouped(`SELECT client,model,category,scope,origin,COUNT(*) n FROM refusals${and} void_reason IS NULL GROUP BY 1,2,3,4,5`)) row(r)[r.origin === 'window' ? 'inWindow' : r.scope === 'whole' ? 'refused' : 'partial'] += r.n;
    for (const x of rows.values()) x.dispatched = Math.max(x.dispatched, x.refused + x.partial); // 有拒绝就至少派过这么多次
    return [...rows.values()].map((r) => ({ ...r, rate: r.dispatched ? Math.round((r.refused + r.partial) / r.dispatched * 1000) / 10 : null, smallSample: r.dispatched < 5 }));
  }
}

// 显示状态：由事实现算。alive=false 表示执行后台现在不在，开着的 run 不能说还在跑。
export function statusOf(store, task, { now = Date.now(), quietMs = 9e5, backendUp = true, waitingFor = null, heldBy = () => null, verifyMs = null } = {}) {
  const run = store.lastRun(task.id);
  const base = { since: run?.ended_at ?? run?.started_at ?? task.created_at };
  const review = task.cross_review && JSON.parse(task.cross_review);
  if (run?.ended_at && run.end_reason === 'done' && ['reviewing', 'fixing'].includes(review?.stage))
    return { ...base, code: 'running', label: review.stage === 'reviewing' ? '交叉审阅中' : '等待返修' };
  if (store.takenOver(task.id)) return { ...base, code: 'taken-over', label: '已接管到终端' };
  // 续接文件写好了在等条件：任务没结束，还在排队
  if (run?.end_reason === 'continued') {
    const wait = store.continueWaiting(task.id);
    if (wait) return { ...base, code: 'queued', label: `等着续接：在等${wait.why}`, waitingFor };
  }
  // 被线路挡回来的那一轮不算结束，任务回到排队
  if (!run || run.end_reason === 'line' || (run.end_reason === 'continued' && store.lineWaiting(task.id)) || (['continued', 'stopped'].includes(run.end_reason) && store.lastEvent(task.id, ...WAITS)?.kind === 'cancelled')) {
    if (store.lineWaiting(task.id)) { const line = heldBy(task); return { since: store.lineSince(task.id).since, code: 'queued', label: line ? `等${line}恢复` : '排队', waitingFor }; }
    const cancelled = store.lastEvent(task.id, 'cancelled');
    if (!cancelled) return { ...base, code: 'queued', label: '排队', waitingFor };
    let merged = null; try { merged = JSON.parse(cancelled.data || 'null')?.merged ?? null; } catch {}
    return merged ? { ...base, code: 'merged', label: '已合并', mergedInto: merged } : { ...base, code: 'stopped', label: REASON.stopped };
  }
  if (run.ended_at) return { ...base, code: run.end_reason, label: REASON[run.end_reason] ?? run.end_reason };
  if (backendUp && store.stuck(run)) return { ...base, code: 'unverified', label: '待核对（要收尾，但有进程清不掉，先占着目录和设备）' };
  const last = Math.max(run.started_at, store.get('SELECT at FROM activity WHERE task=?', task.id)?.at ?? 0);
  if (!backendUp || run.phase === 'unknown' || (run.unverified_at && now - run.unverified_at >= DOUBT_SHOWN_MS)) {
    if (!backendUp || !verifyMs || !run.unverified_at) return { ...base, code: 'unverified', label: '待核对' };
    const moving = last > run.unverified_at, left = Math.max(1, Math.ceil((Math.max(run.unverified_at, last) + verifyMs - now) / 60_000));
    return { ...base, code: 'unverified', label: moving ? `待核对（任务还有动静，没停它；再有 ${left} 分钟没动静才收尾）` : `待核对（${left} 分钟内没结论就收尾）` };
  }
  if (store.pendingPermissions(task.id).length) return { ...base, code: 'permission', label: REASON.permission };
  if (run.background && !run.stopping) {
    const { since, notice, count, waiting, collectable, exited, stale } = JSON.parse(run.background);
    if (exited) return { ...base, code: 'running', label: '后台命令已退出，等 AI 接着做' };
    if (!stale) return { ...base, code: 'running', label: '话说完了，还挂着后台命令', background: { since, notice, count, waiting, collectable } };
  }
  const quiet = now - last > quietMs;
  const row = store.lastEvent(task.id, 'subagents-wait', 'subagents-resumed'), wait = row?.kind === 'subagents-wait' ? JSON.parse(row.data) : null;
  const waiting = wait?.n === run.n ? { label: wait.count ? `在等子代理，还有 ${wait.count} 个` : '子代理已交回，等它接着做', waitingSubagents: wait.count } : null;
  // 最近一句插话没落实的，在状态里说一声
  const said = store.get('SELECT state,at FROM messages WHERE run=? ORDER BY at DESC,id DESC LIMIT 1', run.id);
  const note = { failed: '最近一句插话没送到，可以重试', lost: '最近一句插话没核到送达', pending: said && now - said.at > 5000 ? '有一句插话在核对送没送到' : null }[said?.state];
  return { ...base, code: 'running', label: note ? `在跑（${note}）` : '在跑', quiet, lastActivityAt: last, ...(quiet ? { note: `${Math.floor((now - last) / 60_000)} 分钟没动静` } : {}), ...waiting };
}
