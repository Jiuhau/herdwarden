// 工作台的后台任务：把页面要做的几件事转给调度。页面只给操作名和简单的值，这里逐个查过再发。
// 调度的令牌每次现读，不离开这个进程。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { accountNamer, cut, field, isObject, loadRegistry, readJson, readRetry, run, writeJson, UserError } from './util.mjs';
import { pendingAccounts } from './quota.mjs';
import { startInShell } from '../../window/lib/shell-start.mjs';

export const TASK_LIMIT = 400;
export const TEXT_LIMIT = 20_000;
const RETRY_SECONDS = [1, 2, 5, 10];
const IDLE_SECONDS = 45;
// 插件的回复最多 4 MB（中控台的约定），过程记录特别长时再截短一点
const PAGE_BYTES = 3_600_000;

const TASK_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const REQUEST_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,119}$/;
const ACCOUNT_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SCHEDULER_NOTE = '\n\n---\n（调度说明）'; // 给 AI 的附言，不是派活人写的
const TIERS = ['now', 'step', 'restart'];
const ENDED = ['done', 'stopped', 'refused', 'quota', 'crashed', 'unclear', 'failed', 'merged'];
// 开接管窗口时清掉的变量：只选账号，不带进别的会话
const INHERITED = ['DISPATCH_ROLE', 'DISPATCH_MAIN', 'DISPATCH_MAIN_PANE', 'DISPATCH_TOKEN', 'DISPATCH_RESULT_FILE', 'DISPATCH_LEDGER',
  'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CLAUDE_PID', 'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'KIMI_SESSION_ID', 'KIMI_CODE_SESSION_ID'];

export class SchedulerError extends UserError {
  constructor(message, code = 'ERROR') { super(message, code); }
}
const down = (message = '调度程序没启动') => new SchedulerError(message, 'DOWN');

export function want(value, pattern, what) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new UserError(`${what}不对`);
  return value;
}

export function words(value, what, limit = TEXT_LIMIT) {
  if (typeof value !== 'string' || !value.trim()) throw new UserError(`${what}不能空着`);
  if (value.length > limit && Array.from(value).length > limit) throw new UserError(`${what}太长，最多 ${limit} 字`);
  return value;
}

export function clip(value, limit = TEXT_LIMIT) {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : JSON.stringify(value, null, 2);
  const short = cut(text, limit);
  return [short, short !== text];
}

// ---------- AI 做了什么，摊成一行行 ----------
function toolRow(item) {
  const detail = isObject(item.detail) ? item.detail : {};
  const kind = detail.type, file = detail.filePath ?? null;
  const joined = (...parts) => parts.filter(Boolean).join('\n');
  if (kind === 'shell') return ['运行命令', joined(detail.command, detail.output), null];
  if (kind === 'read') return ['看文件', file, null];
  if (kind === 'write') return ['写文件', joined(file, detail.content), file];
  if (kind === 'edit') {
    const lines = (text, mark) => (text ? String(text).replace(/(\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/).map((l) => mark + l) : []);
    const change = detail.unifiedDiff || [...lines(detail.oldString, '- '), ...lines(detail.newString, '+ ')].join('\n');
    return ['改文件', joined(file, change), file];
  }
  if (kind === 'search') return ['搜索', detail.query, null];
  if (kind === 'fetch') return ['打开网页', detail.url, null];
  if (kind === 'sub_agent') return ['派小助手', detail.description, null];
  if (kind === 'plan' || kind === 'plain_text') return [field(detail.label) || '计划', detail.text, null];
  return [field(item.name) || '用工具', detail.input, null];
}

/** 引擎给的是 ISO 文字，别处是毫秒；页面只认毫秒。 */
export function when(value) {
  if (typeof value === 'string') {
    const at = Date.parse(value);
    return Number.isNaN(at) ? 0 : at;
  }
  return typeof value === 'number' ? value : 0;
}

const IMAGE_LINK = /!\[[^\]]*\]\((?:file:\/\/\/)?([^)\s]+)\)/g;
const IMAGE_ONLY = /^\s*(?:!\[[^\]]*\]\([^)]*\)\s*)+$/;
const unquote = (s) => s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (m) => Buffer.from(m.replaceAll('%', ''), 'hex').toString('utf8'));

export function processRow(entry) {
  const kind = entry.type;
  const row = { at: when(entry.at), key: field(String(entry.callId || entry.messageId || ''), 120), status: '', file: null };
  let text;
  if (kind === 'tool_call') {
    const [title, body, file] = toolRow(entry);
    Object.assign(row, { kind: 'tool', title, status: entry.status || '', file: field(file, 400) || null });
    text = body;
    if (entry.status === 'failed') text = [clip(body)[0], '出错：' + clip(entry.error, 2000)[0]].filter(Boolean).join('\n');
  } else if (kind === 'assistant_message' && typeof entry.text === 'string' && IMAGE_ONLY.test(entry.text)) {
    // AI 每看一张图引擎记一条只有图片链接的消息，它什么都没说，当一步显示
    const paths = [...entry.text.matchAll(IMAGE_LINK)].map((m) => unquote(m[1]));
    Object.assign(row, { kind: 'tool', title: paths.length === 1 ? '看了截图' : `看了 ${paths.length} 张截图`, status: 'completed',
      file: paths.length ? field(paths[0], 400) : null });
    text = '';
  } else if (['user_message', 'assistant_message', 'reasoning'].includes(kind)) {
    Object.assign(row, { kind: { user_message: 'user', assistant_message: 'ai', reasoning: 'think' }[kind],
      title: { user_message: '发给它的', assistant_message: '它说', reasoning: '它在想' }[kind] });
    text = entry.text;
    if (kind === 'user_message' && typeof text === 'string') text = text.split(SCHEDULER_NOTE)[0];
    if (kind === 'assistant_message' && typeof text === 'string') text = text.replace(IMAGE_LINK, '（截图）');
  } else if (kind === 'error') {
    Object.assign(row, { kind: 'note', title: '出错' });
    text = entry.message || entry.error;
  } else if (kind === 'compaction') {
    Object.assign(row, { kind: 'note', title: '整理了一次上下文' });
    text = '';
  } else if (kind === 'todo') {
    Object.assign(row, { kind: 'note', title: '待办清单' });
    text = (entry.items || []).filter(isObject).map((i) => (i.completed ? '✓ ' : '· ') + String(i.text ?? '')).join('\n');
  } else {
    Object.assign(row, { kind: 'note', title: '其他记录' });
    text = Object.fromEntries(Object.entries(entry).filter(([k]) => k !== 'at' && k !== 'type'));
  }
  [row.text, row.cut] = clip(text);
  return row;
}

function question(raw) {
  const detail = isObject(raw.detail) ? raw.detail : {};
  const given = isObject(detail.input) ? detail.input : {};
  const questions = (given.questions || []).filter((q) => isObject(q) && typeof q.question === 'string').map((q) => ({
    question: q.question, header: field(q.header), multi: q.multiSelect === true,
    options: (q.options || []).filter((o) => isObject(o) && typeof o.label === 'string').map((o) => ({ label: o.label, description: field(o.description, 600) })),
  }));
  const [text, isCut] = questions.length ? ['', false] : clip(given.plan || given.command || (Object.keys(given).length ? given : ''), 8000);
  return { id: raw.id, at: raw.at ?? null, title: field(raw.title || detail.name, 200), tool: field(detail.name, 120),
    description: field(detail.description, 1000), questions, text, cut: isCut };
}

/** 文件里的接管记录。上次关掉时窗口开到一半的，有面板号就当开成了。 */
function takeoversIn(stored) {
  const rows = Object.entries(isObject(stored) ? stored : {}).filter(([k, v]) => TASK_RE.test(k) && isObject(v));
  for (const [, item] of rows) if (item.state === 'opening') item.state = item.paneId ? 'open' : 'failed';
  return Object.fromEntries(rows);
}

export class Tasks {
  /**
   * windows() 回窗口清单（和 /window-map 一样的结构）；focus(pane) 把窗口调到前面；
   * onChange({all, tasks}) 在任务有变化时调用，攒 0.25 秒一批。
   */
  constructor(settings, { onChange = () => {}, windows = null, focus = null, herdr = null, start = null, env = process.env } = {}) {
    this.settings = settings;
    this.file = path.join(settings.stateDir, 'takeovers.json');
    this.onChange = onChange;
    this.windows = windows;
    this.focus = focus;
    this.herdr = herdr || ((args, timeout) => this.runHerdr(args, timeout));
    this.startCommand = start || (() => this.startScheduler());
    this.env = env;
    this.starting = false;
    this.startError = '';
    this.online = false;
    this.seq = null;
    this.missing = new Map();
    this.changed = new Set();
    this.batch = null;
    this.closed = false;
    this.stream = null;
    this.waits = new Set();
    this.queue = Promise.resolve();
    this.openingTasks = new Set();
    this.asking = []; // 上一次读到的任务类待处理
    this.takeovers = {};
    this.moved = false;
    this.unread = null; // 接管记录这会儿读不出来时，是这期间改过的那几条
    this.reload();
  }

  /**
   * 重读接管记录。文件里除了各个任务，还有一项 moved：旧位置的记录已经搬过来了。
   * 文件在、这一下却读不出来（被别的程序占着）时不当成空的：手上的留着，不搬旧的、也不写回去，下回动手前再读。
   */
  reload() {
    this.stamp = this.fileStamp();
    let stored;
    try { stored = readRetry(this.file); } catch (error) {
      if (!this.unread) console.error(new Date().toISOString(), 'takeovers', '接管记录读不出来，先用手上的，这次不搬旧位置的：', error.code || error.message);
      this.unread ??= new Map();
      return;
    }
    const waiting = this.unread;
    this.unread = null;
    this.moved = stored?.moved === true;
    this.takeovers = takeoversIn(stored);
    // 读不出来那段时间里记的、收回的，补到读回来的上面
    for (const [task, item] of waiting ?? []) {
      if (item) this.takeovers[task] = Object.assign(item, { ...this.takeovers[task], ...item }); // 还是原来那个对象，正在开窗的那边认得
      else delete this.takeovers[task];
    }
    this.missing.clear();
    if (waiting?.size) this.save();
  }

  fileStamp() {
    try { const s = fs.statSync(this.file); return `${s.mtimeMs}:${s.size}`; } catch { return ''; }
  }

  /** 重启时，上一个接口可能还在把开到一半的窗口开完、接着记它的面板号，所以动手前先看文件变没变。 */
  sync() {
    if (this.unread || this.fileStamp() !== this.stamp) this.reload();
    this.adopt();
  }

  /**
   * 接管记录以前放在中控台的数据目录，搬过来一次；旧文件留着不删，搬成以后不再看。
   * 占到端口才能搬：没占到说明旧接口还在跑、还在往那边记。这次读不了就先不算搬过，下回动手前再试。
   */
  adopt() {
    if (this.moved || this.unread) return;
    let old;
    try { old = JSON.parse(fs.readFileSync(path.join(this.settings.consoleData, 'takeovers.json'), 'utf8').replace(/^\uFEFF/, '')); } catch (error) {
      if (error.code === 'ENOENT') this.moved = true;
      return;
    }
    this.takeovers = { ...takeoversIn(old), ...this.takeovers };
    this.moved = true;
    this.save();
  }

  // ---------- 和调度通话 ----------
  headers() {
    let token = '';
    try { token = fs.readFileSync(path.join(this.settings.schedulerData, 'api-token'), 'utf8').trim(); } catch {}
    if (!token) throw down('调度程序还没启动过');
    return { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  }

  call(op, args = {}, timeout = 15) {
    const headers = this.headers(), body = Buffer.from(JSON.stringify(args), 'utf8');
    return new Promise((resolve, reject) => {
      let sent = false, settled = false;
      const fail = (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } };
      const request = http.request({ host: '127.0.0.1', port: this.settings.apiPort, method: 'POST', path: '/v1/' + op,
        headers: { ...headers, 'content-length': body.length }, agent: false }, (response) => {
        const chunks = [];
        response.on('data', (c) => chunks.push(c));
        response.on('error', () => fail(new SchedulerError('和调度程序的连接断了，看一眼最新状态再决定要不要重试', 'LOST')));
        response.on('aborted', () => fail(new SchedulerError('和调度程序的连接断了，看一眼最新状态再决定要不要重试', 'LOST')));
        response.on('end', () => {
          if (settled) return;
          let value;
          try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return fail(new SchedulerError('调度程序的回复读不懂', 'FORMAT')); }
          if (response.statusCode === 401) return fail(new SchedulerError('和调度程序对不上口令，重启它再试', 'TOKEN'));
          settled = true;
          clearTimeout(timer);
          if (isObject(value) && value.ok === true) return resolve(value.result);
          const error = isObject(value) && isObject(value.error) ? value.error : {};
          return reject(new SchedulerError(field(error.message, 600) || '调度程序没做成，也没说原因', field(error.code) || 'ERROR'));
        });
      });
      const timer = setTimeout(() => {
        fail(new SchedulerError(sent ? '调度程序没有及时回应，看一眼最新状态再决定要不要重试' : '连不上调度程序', 'TIMEOUT'));
        request.destroy();
      }, timeout * 1000);
      request.on('socket', (socket) => socket.once('connect', () => { sent = true; }));
      request.on('error', () => fail(sent ? new SchedulerError('和调度程序的连接断了，看一眼最新状态再决定要不要重试', 'LOST') : down()));
      request.end(body);
    });
  }

  // ---------- 事件 ----------
  watch() {
    this.follow();
    this.takeoverTimer = setInterval(() => { this.checkTakeovers().catch(() => {}); }, 5000);
    this.takeoverTimer.unref();
  }

  async follow() {
    let fails = 0;
    while (!this.closed) {
      try {
        await this.readEvents();
        fails = 0;
        continue;
      } catch {
        const was = this.online;
        this.online = false;
        if (was) { fails = 0; this.notify(null); }
      }
      await this.pause(RETRY_SECONDS[Math.min(fails, RETRY_SECONDS.length - 1)] * 1000);
      fails++;
    }
  }

  pause(ms) {
    return new Promise((resolve) => {
      const wake = () => { clearTimeout(timer); this.waits.delete(wake); resolve(); };
      const timer = setTimeout(wake, ms);
      this.waits.add(wake);
    });
  }

  wake() { for (const wake of [...this.waits]) wake(); }

  /** 静默一阵后正常返回，让外面从最后看到的序号重连。 */
  readEvents() {
    const headers = this.headers();
    return new Promise((resolve, reject) => {
      const request = http.get({ host: '127.0.0.1', port: this.settings.apiPort, agent: false,
        path: '/v1/events' + (this.seq !== null ? `?after=${this.seq}` : ''), headers }, (response) => {
        if (response.statusCode !== 200) { request.destroy(); return reject(new Error('没有事件流')); }
        if (!this.online || this.seq === null) {
          // 断开期间漏掉的，一次整体重读就都补上了
          this.online = true;
          this.startError = '';
          this.notify(null);
        }
        let rest = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          const lines = (rest + chunk).split('\n');
          rest = lines.pop();
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            let event;
            try { event = JSON.parse(line.slice(5)); } catch { request.destroy(); return reject(new Error('事件读不懂')); }
            if (Number.isInteger(event.seq)) this.seq = event.seq;
            this.notify(event.task ?? null);
          }
        });
        response.on('end', () => reject(new Error('事件流断了')));
        response.on('error', reject);
      });
      request.setTimeout(IDLE_SECONDS * 1000, () => { resolve(); request.destroy(); });
      request.on('error', reject);
      request.on('close', () => { this.stream = null; reject(new Error('事件流断了')); });
      this.stream = request;
    });
  }

  /** 一阵变化合成一次；null 表示全部重读。 */
  notify(task) {
    this.changed.add(task);
    if (this.batch || this.closed) return;
    this.batch = setTimeout(() => {
      const changed = this.changed;
      this.changed = new Set();
      this.batch = null;
      if (!this.closed) this.onChange({ all: changed.has(null), tasks: [...changed].filter(Boolean).sort() });
    }, 250);
  }

  close() {
    this.closed = true;
    clearTimeout(this.batch);
    clearInterval(this.takeoverTimer);
    this.stream?.destroy();
    this.wake();
  }

  // ---------- 读 ----------
  downReason() {
    const guard = readJson(path.join(this.settings.schedulerData, 'guard.json'), {});
    return isObject(guard?.gaveUp) ? field(guard.gaveUp.reason, 400) || '原因没记下来' : null;
  }

  async snapshot() {
    const base = { ok: true, state: 'up', message: '', tasks: [], limited: false, alerts: [], paused: {},
      starting: this.starting, startError: this.startError };
    let health, tasks;
    try {
      health = await this.call('health');
      tasks = await this.call('list', { limit: TASK_LIMIT });
    } catch (error) {
      if (!(error instanceof SchedulerError)) throw error;
      const stopped = error.code === 'DOWN' ? this.downReason() : null;
      return { ...base, state: error.code === 'DOWN' ? 'down' : 'error', message: stopped ? `调度程序已停下：${stopped}` : error.message };
    }
    this.sync();
    const taken = Object.fromEntries(Object.entries(this.takeovers).map(([k, v]) => [k,
      Object.fromEntries(['state', 'paneId', 'line', 'cwd', 'error', 'notes'].map((x) => [x, v[x] ?? null]))]));
    return {
      ...base,
      // 难度的叫法用管家的；装难度之前派的任务没有，页面自己写「没填」
      tasks: tasks.map((t) => ({ ...t, difficultyText: this.settings.difficulty?.DIFFICULTIES[t.difficulty] ?? null,
        ...(t.status.code === 'taken-over' || taken[t.id]?.state === 'opening' ? { takeover: taken[t.id] ?? null } :
          taken[t.id]?.state === 'released' ? { takeoverError: taken[t.id].error } : {}) })),
      limited: tasks.length >= TASK_LIMIT, paused: health.paused || {}, backend: Boolean(health.ok),
      alerts: (health.alerts || []).map((a) => ({ kind: a.kind ?? null, message: field(a.message, 600), detail: a.detail ? field(a.detail, 300) : null, dismiss: a.dismiss ?? null, at: a.at ?? null, count: a.count ?? null })),
    };
  }

  async show(payload) {
    const task = want(payload.task, TASK_RE, '任务编号');
    const detail = await this.call('show', { task });
    const result = await this.call('result', { task });
    delete detail.processes;
    [detail.prompt, detail.promptCut] = clip(detail.prompt, 100_000);
    detail.result = Object.fromEntries(['reason', 'reasonLabel', 'detail', 'endedAt'].map((k) => [k, result[k] ?? null]));
    [detail.result.text, detail.result.cut] = clip(result.text, 100_000);
    detail.permissions = (detail.permissions || []).map(question);
    return { ok: true, task: detail };
  }

  async process(payload) {
    const args = { task: want(payload.task, TASK_RE, '任务编号'), limit: 50 };
    if (payload.before !== undefined && payload.before !== null) {
      if (!isObject(payload.before) || JSON.stringify(payload.before).length > 500) throw new UserError('翻页位置不对');
      args.before = payload.before;
    }
    if (payload.segment !== undefined && payload.segment !== null) {
      if (!Number.isInteger(payload.segment) || payload.segment < 1 || payload.segment > 99) throw new UserError('没有这一段');
      args.segment = payload.segment;
    }
    const page = await this.call('process', args, 30);
    const entries = page.entries.map(processRow);
    for (let limit = 10_000; limit >= 1000 && Buffer.byteLength(JSON.stringify(entries)) > PAGE_BYTES; limit = Math.floor(limit / 2)) {
      for (const row of entries) {
        const [text, isCut] = clip(row.text, limit);
        if (isCut) Object.assign(row, { text, cut: true });
      }
    }
    return { ok: true, entries, hasOlder: Boolean(page.hasOlder), cursor: page.cursor ?? null };
  }

  /** AI 用它自己的工具改过的文件；命令改的这里看不出来。 */
  async files(payload) {
    const task = want(payload.task, TASK_RE, '任务编号'), seen = new Map();
    let whole = true, budget = 20;
    const handoffs = (await this.call('show', { task })).handoffs || 0;
    // 换过新会话接着做的任务，每个会话一段过程
    const segments = handoffs ? Array.from({ length: handoffs + 1 }, (_, i) => handoffs + 1 - i) : [null];
    for (const segment of segments) {
      let before = null;
      for (;;) {
        if (!budget) { whole = false; break; }
        budget--;
        const page = await this.call('process', { task, limit: 200, ...(segment ? { segment } : {}), ...(before ? { before } : {}) }, 30);
        for (const row of page.entries.map(processRow)) {
          if (row.file && row.status !== 'failed') {
            const item = seen.get(row.file) || { path: row.file, times: 0 };
            item.times++;
            seen.set(row.file, item);
          }
        }
        before = page.cursor;
        if (!page.hasOlder || !before) break;
      }
    }
    const key = (s) => s.toLowerCase();
    return { ok: true, files: [...seen.values()].sort((a, b) => (key(a.path) < key(b.path) ? -1 : key(a.path) > key(b.path) ? 1 : 0)), whole };
  }

  // ---------- 改 ----------
  async say(payload) {
    const tier = payload.tier ?? 'step';
    if (!TIERS.includes(tier)) throw new UserError('插话方式不对');
    return { ok: true, ...await this.call('say', { task: want(payload.task, TASK_RE, '任务编号'), text: words(payload.text, '要说的话'),
      tier, requestId: want(payload.requestId, REQUEST_RE, '请求编号') }, 90) };
  }

  async collect(payload) {
    return { ok: true, task: await this.call('collect', { task: want(payload.task, TASK_RE, '任务编号'), notice: payload.notice }, 90) };
  }

  async stop(payload) {
    return { ok: true, task: await this.call('stop', { task: want(payload.task, TASK_RE, '任务编号'), why: '用户在中控台停的' }, 90) };
  }

  async resume(payload) {
    const args = { task: want(payload.task, TASK_RE, '任务编号'), requestId: want(payload.requestId, REQUEST_RE, '请求编号') };
    if (payload.text) args.text = words(payload.text, '要说的话');
    return { ok: true, ...await this.call('resume', args, 90) };
  }

  /** 能接任务的活窗口，按面板号。Herdr 读不到时回 null。 */
  async targets() {
    const result = this.windows ? await this.windows() : null;
    if (!result?.ok || result.source !== 'live') return null;
    return new Map(result.payload.items.filter((i) => isObject(i) && i.session).map((i) => [i.id, i]));
  }

  async transfer(payload) {
    const targets = await this.targets();
    if (!targets) throw new UserError('现在读不到窗口清单，先别移交');
    const target = targets.get(payload.toPane);
    if (!target || target.role === 'child') throw new UserError('这个窗口接不了任务，换一个');
    const args = { to: target.session, toName: field(target.name, 108) };
    if (['claude', 'codex', 'kimi', 'agy'].includes(target.client)) args.toClient = target.client;
    if (payload.task) args.task = want(payload.task, TASK_RE, '任务编号');
    else {
      args.from = want(payload.from, SESSION_RE, '窗口会话');
      if (args.from === args.to) throw new UserError('任务本来就在这个窗口');
    }
    return { ok: true, name: args.toName, ...await this.call('transfer', args) };
  }

  async unpause(payload) {
    return { ok: true, ...await this.call('unpause', { account: want(payload.account, ACCOUNT_RE, '账号') }) };
  }

  async handled(payload) {
    if (!Number.isInteger(payload.id)) throw new UserError('消息编号不对');
    return { ok: true, ...await this.call('ack', { ids: [payload.id] }) };
  }

  /** 签收已关窗口留下的已结束任务未读提醒。支持按单任务 { task } 或按已关父窗口 { from }。 */
  async ack(payload) {
    const targets = await this.targets();
    if (!targets) throw new UserError('现在读不到窗口清单，先别签收');
    const live = new Set([...targets.values()].map((i) => i.session));
    let endedIds;
    if (payload.task !== undefined && payload.task !== null) {
      const taskId = want(payload.task, TASK_RE, '任务编号');
      const detail = await this.call('show', { task: taskId });
      if (live.has(detail.parent)) throw new UserError('原窗口还开着，不能在这里签收');
      if (!ENDED.includes(detail.status?.code)) throw new UserError('任务还没结束，不能签收');
      if (!(detail.unread > 0)) return { ok: true, count: 0 };
      endedIds = new Set([taskId]);
    } else {
      const from = want(payload.from, SESSION_RE, '窗口会话');
      if (live.has(from)) throw new UserError('原窗口还开着，不能在这里签收');
      const list = await this.call('list', { limit: TASK_LIMIT });
      endedIds = new Set(list.filter((t) => t.parent === from && ENDED.includes(t.status?.code) && t.unread > 0).map((t) => t.id));
      if (!endedIds.size) return { ok: true, count: 0 };
    }
    // 不带 forUser: true，普通 done/failed 结束提醒 forUser 为 0
    const ids = [...new Set((await this.call('inbox', {})).filter((i) => endedIds.has(i.task) && !i.readAt && Number.isInteger(i.id)).map((i) => i.id))];
    if (!ids.length) return { ok: true, count: 0 };
    const done = await this.call('ack', { ids });
    return { ok: true, count: Number.isInteger(done?.acked) ? done.acked : ids.length };
  }

  /** 关掉「调度断过」那条提醒；下次再出意外会重新出现。 */
  async dismissAlert(payload) {
    return { ok: true, ...await this.call('dismiss-alert', { kind: want(payload.kind, /^restarted$/, '提醒种类') }) };
  }

  start() {
    if (this.starting) return { ok: true, starting: true };
    this.starting = true;
    this.startError = '';
    Promise.resolve().then(this.startCommand).then((error) => error, () => '没启动起来，等了很久没有结果').then((error) => {
      this.starting = false;
      this.startError = field(error || '', 600);
      this.wake();
      this.notify(null);
    });
    return { ok: true, starting: true };
  }

  /** 回空字符串表示启动成了，否则是原因。 */
  async startScheduler() {
    const done = await run(process.execPath, [this.settings.schedulerCli, 'start', '--json'], { timeout: 150_000, env: await loginPath(this.env) });
    if (!done.code) return '';
    try { return JSON.parse(done.stdout).error.message; } catch { return '没启动起来，原因没读到'; }
  }

  // ---------- 要授权和要回答的 ----------
  async permit(payload) {
    const task = want(payload.task, TASK_RE, '任务编号'), decision = payload.decision;
    if (decision !== 'allow' && decision !== 'deny') throw new UserError('只能允许或拒绝');
    const waiting = (await this.call('show', { task })).permissions || [];
    const raw = waiting.find((p) => p.id === payload.id);
    if (!raw) throw new UserError('这条已经处理过了');
    const { questions } = question(raw);
    let response = {};
    if (decision === 'allow' && questions.length) {
      const answers = payload.answers, wanted = new Set(questions.map((q) => q.question));
      if (!isObject(answers) || Object.keys(answers).length !== wanted.size || !Object.keys(answers).every((k) => wanted.has(k))) {
        throw new UserError('每个问题都要回答');
      }
      response = { updatedInput: { ...raw.detail.input, answers: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, words(v, '回答', 4000)])) } };
    } else if (decision === 'deny' && payload.note) response = { message: words(payload.note, '说明', 4000) };
    const result = await this.call('permit', { id: raw.id, decision, response }, 30);
    if (waiting.length === 1) {
      // 答完了，喊人来答的那条也算处理了
      try {
        const ids = (await this.call('inbox', { forUser: true })).filter((i) => i.task === task && i.kind === 'permission').map((i) => i.id);
        if (ids.length) await this.call('ack', { ids });
      } catch (error) { if (!(error instanceof SchedulerError)) throw error; }
    }
    return { ok: true, ...result };
  }

  // ---------- 接管 ----------
  save() {
    if (this.unread) return; // 文件里原来的还没读到，写回去会盖掉
    try { writeJson(this.file, this.moved ? { moved: true, ...this.takeovers } : this.takeovers); } catch {}
    this.stamp = this.fileStamp();
  }

  set(task, values) {
    this.sync();
    const item = this.takeovers[task] = { ...(this.takeovers[task] || {}), ...values };
    this.unread?.set(task, item);
    this.save();
    this.notify(task);
    return item;
  }

  async runHerdr(args, timeout = 8) {
    const herdr = this.settings.herdr();
    const done = await run(herdr.bin, [...herdr.prefix, ...args], { timeout: timeout * 1000, env: herdr.env });
    let value;
    try { value = JSON.parse(done.stdout || done.stderr); } catch { value = {}; }
    if (done.code || !isObject(value) || !('result' in value)) {
      const error = isObject(value?.error) ? value.error : {};
      throw new SchedulerError(field(error.message, 300) || 'Herdr 没做成', field(error.code) || 'HERDR');
    }
    return value.result;
  }

  /**
   * 记接管、建面板、放回后台这几件事排队做：放回后台要问调度、问 Herdr，这中间开窗那一边不能接着往下走，
   * 不然调度在后台接着跑、窗口又把同一个会话接起来。
   */
  locked(work) {
    const done = this.queue.then(work);
    this.queue = done.catch(() => {});
    return done;
  }

  /** 只给命令时先停后台。开窗时等终端就绪才停，免得空等一场就打断正在做的事。 */
  async takeover(payload) {
    const task = want(payload.task, TASK_RE, '任务编号'), opening = payload.open === true;
    if (this.openingTasks.has(task)) throw new SchedulerError('正在接管这个任务');
    this.openingTasks.add(task);
    let handedOff = false;
    try {
      if (opening) {
        const item = await this.locked(() => {
          if (this.takeovers[task] && this.takeovers[task].state !== 'released') throw new SchedulerError('已经接管过了');
          return this.set(task, { state: 'opening', paneId: null, line: '', cwd: null, notes: [], error: '',
            sessionId: null, reserved: false, starting: false, at: Date.now() });
        });
        this.opening = this.openWindow(task, item).finally(() => this.openingTasks.delete(task));
        handedOff = true;
        return { ok: true, opening };
      }
      const info = await this.call('takeover', { task }, 120);
      const line = field(info.line, 2000);
      await this.locked(() => this.set(task, { state: 'manual', paneId: null, line, cwd: info.cwd,
        sessionId: info.sessionId, reserved: true, notes: info.notes || [], error: '', at: Date.now() }));
      return { ok: true, line, cwd: info.cwd, notes: info.notes || [], opening };
    } finally {
      if (!handedOff) this.openingTasks.delete(task);
    }
  }

  async workspace(parent, cwd) {
    for (const item of ((await this.targets()) || new Map()).values()) {
      if (item.session === parent) return item.id.split(':')[0];
    }
    const spaces = (await this.herdr(['workspace', 'list'])).workspaces;
    const folders = [];
    for (let at = path.resolve(cwd); ; at = path.dirname(at)) {
      folders.push(path.basename(at).toLowerCase());
      if (path.dirname(at) === at) break;
    }
    const rank = (w) => { const i = folders.indexOf(String(w.label).toLowerCase()); return i < 0 ? 99 : i; };
    const ranked = [...spaces].sort((a, b) => rank(a) - rank(b) || Number(!a.focused) - Number(!b.focused));
    if (!ranked.length) throw new SchedulerError('Herdr 里没有工作区');
    return ranked[0].workspace_id;
  }

  async openWindow(task, item) {
    let pane = null, anchor = null, view = null, sent = false;
    const current = () => this.takeovers[task] === item;
    const guard = async () => {
      if (!current()) throw new SchedulerError('接管已撤销');
      const { pane: live } = await this.herdr(['pane', 'get', pane]);
      if (!anchor.terminal_id || !live || ['pane_id', 'tab_id', 'workspace_id', 'terminal_id'].some(key => live[key] !== anchor[key])) {
        throw new SchedulerError('新面板身份已变化', 'REPLACED');
      }
      if (live.agent || live.agent_session || live.launch_pending) throw new SchedulerError('面板里已有客户端');
    };
    try {
      view = await this.call('show', { task });
      if (!view.sessionId || view.status.code === 'taken-over') throw new SchedulerError('会话已被接管或已不存在');
      const registry = loadRegistry(this.settings.registry);
      const account = registry.accounts.find((a) => a.id === view.account);
      const client = account && registry.clients.find((c) => c.id === account.client);
      if (!client) throw new Error('登记里没有这个账号');
      const homeKey = client.capabilities?.homeEnv;
      // 和平时开窗口用的开关一样：选定账号，不继承别的会话
      const env = {};
      for (const a of registry.accounts) if (a.client === account.client) for (const key of Object.keys(a.env || {})) env[key] = '';
      Object.assign(env, account.env || {});
      if (homeKey) env[homeKey] = account.home;
      env.AI_POOL_ACCOUNT = account.id;
      for (const key of INHERITED) env[key] = '';
      const workspace = await this.workspace(view.parent, view.cwd);
      const created = await this.locked(async () => {
        if (!current()) return null;
        const made = await this.herdr(['tab', 'create', '--workspace', workspace, '--cwd', view.cwd, '--no-focus',
          ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`])], 20);
        pane = made.root_pane.pane_id;
        anchor = made.root_pane;
        item = this.set(task, { paneId: pane, sessionId: view.sessionId });
        return made;
      });
      if (!created) return;
      try { await this.herdr(['tab', 'rename', created.root_pane.tab_id, field('接管·' + view.name, 80)]); } catch {} // 没起上好名字也能用
      await startInShell({ ...this.shell, paneId: pane, cwd: view.cwd, requirePrompt: true, guard,
        screen: async () => (await this.herdr(['pane', 'read', pane, '--source', 'visible', '--lines', '6'])).read.text,
        start: async () => {
          const { panes } = await this.herdr(['pane', 'list']);
          if (panes.some(p => p.agent_session?.value === view.sessionId) ||
            Object.values(this.takeovers).some(t => t !== item && t.state !== 'released' && t.sessionId === view.sessionId)) {
            throw new SchedulerError('这个会话已在其他窗口接管');
          }
          await guard();
          await this.locked(() => {
            if (!current()) throw new SchedulerError('接管已撤销');
            item = this.set(task, { starting: true });
          });
          const info = await this.call('takeover', { task }, 120);
          item = this.set(task, { reserved: true, line: field(info.line, 2000), cwd: info.cwd, notes: info.notes || [] });
          if (info.sessionId !== view.sessionId || info.account !== view.account || info.cwd !== view.cwd) {
            throw new SchedulerError('任务的会话、账号或目录已变，请重新接管');
          }
          await guard();
          sent = true;
          await this.herdr(['agent', 'start', `tk-${task.slice(0, 8)}-${Math.floor(Date.now() / 1000) % 100000}`, '--kind', account.client,
            '--pane', pane, '--timeout', '120000', '--', ...(account.args || []), ...info.args], 130);
        } });
      const joined = await this.locked(() => {
        if (!current()) return false;
        item = this.set(task, { state: 'open', starting: false });
        return true;
      });
      if (joined) await this.focus?.(pane);
    } catch (error) {
      const retry = await this.locked(async () => {
        if (!current() || item.state === 'open') return; // 被放回或换掉了，或者只是调到前台没成
        const reason = field(error.message, 300) || 'Herdr 没有回应';
        try {
          // 启动请求可能已生效时保留接管，等用户确认。只收仍属于这次开窗的空面板。
          if (sent && ['TIMEOUT', 'timeout', 'HERDR', 'LOST'].includes(error.code)) {
            throw new SchedulerError('启动结果未确认，请检查窗口');
          }
          if (pane) {
            try {
              await guard();
              await this.herdr(['pane', 'close', pane]);
              await this.herdr(['pane', 'get', pane]);
              throw new SchedulerError('面板仍在，请检查窗口');
            } catch (e) {
              if (e.code !== 'pane_not_found' && e.code !== 'REPLACED') throw e;
            }
          }
          if (item.starting && !item.reserved && ['TIMEOUT', 'LOST', 'FORMAT'].includes(error.code)) {
            throw new SchedulerError('调度的接管结果未确认，请核对任务状态');
          }
          const released = item.reserved ? await this.call('takeover-release', { task }, 40) : null;
          const retry = view?.status.code === 'running' && released?.status.code === 'stopped' &&
            released.sessionId === view.sessionId && released.runs === view.runs;
          item = this.set(task, { state: 'released', starting: false, reserved: false, paneId: null, line: '',
            error: `窗口没开成，可以重新接管。${reason}` });
          return retry;
        } catch (e) {
          this.set(task, { state: 'failed', starting: false, error: `窗口没开成，接管仍在。${reason}。 ${field(e.message, 300)}` });
        }
      });
      // 只有本次接管刚停下的那一轮才续跑。调度会再次检查会话、目录和进程。
      if (retry) {
        try {
          await this.call('resume', { task, requestId: 'console-' + randomUUID() }, 90);
        } catch (e) {
          if (current()) this.set(task, { error: `${item.error} 后台续跑也没成功。${field(e.message, 300)}` });
        }
      }
    }
  }

  release(payload) {
    const task = want(payload.task, TASK_RE, '任务编号');
    return this.locked(async () => {
      this.sync();
      const item = this.takeovers[task] || {};
      if (item.starting && this.openingTasks.has(task)) throw new SchedulerError('正在启动客户端，请等启动结果');
      if (item.state === 'opening' && item.paneId) {
        let there = true;
        try { await this.herdr(['pane', 'get', item.paneId]); } catch (error) {
          if (error.code !== 'pane_not_found') throw error;
          there = false;
        }
        if (there) throw new SchedulerError('窗口还开着，关掉后再放回后台');
      }
      const view = item.reserved === false ? null : await this.call('takeover-release', { task }, 40);
      this.forget(task);
      return { ok: true, task: view };
    });
  }

  forget(task) {
    this.sync();
    delete this.takeovers[task];
    this.unread?.set(task, null);
    this.missing.delete(task);
    this.save();
    this.notify(task);
  }

  /** 窗口确实没了才收回任务：连着两次找不到，而且没有进程还占着会话。 */
  async checkTakeovers() {
    this.sync();
    const waiting = Object.entries(this.takeovers).filter(([task, v]) => !this.openingTasks.has(task) && v.state !== 'released' &&
      (v.state !== 'opening' || v.paneId));
    if (!waiting.length || !this.online || this.checking) return;
    this.checking = true;
    try {
      for (const [task, item] of waiting) {
        let code;
        try { code = (await this.call('show', { task })).status.code; } catch (error) {
          if (error.code !== 'TASK') continue;
          code = 'gone';
        }
        if (this.takeovers[task] !== item) continue;
        if (code !== 'taken-over') { this.forget(task); continue; }
        if (!item.paneId) continue;
        let missing = false;
        try { await this.herdr(['pane', 'get', item.paneId]); } catch (error) { missing = error.code === 'pane_not_found'; }
        if (this.takeovers[task] !== item) continue;
        if (!missing) { this.missing.delete(task); continue; }
        this.missing.set(task, (this.missing.get(task) || 0) + 1);
        if (this.missing.get(task) >= 2) {
          try { await this.release({ task }); } catch {} // 还有东西开着这个会话，过会儿再看
        }
      }
    } finally { this.checking = false; }
  }

  // ---------- 只有用户能做的事 ----------
  async pending(rows) {
    const registry = loadRegistry(this.settings.registry);
    let message = '';
    // 账号类事项是本机算的，调度那头读不到不能连它们一起丢；任务类沿用上一次读到的
    try { this.asking = await this.pendingTasks(registry); } catch (error) {
      if (!(error instanceof UserError)) console.error(new Date().toISOString(), 'todo', error?.stack || error);
      message = error instanceof UserError && error.message ? error.message : '「工作台」的待处理读不出来';
    }
    return { ok: true, items: [...this.asking, ...pendingAccounts(rows, registry)], ...(message ? { message } : {}) };
  }

  async pendingTasks(registry = loadRegistry(this.settings.registry)) {
    const name = accountNamer(registry), out = [], stats = await this.snapshot();
    if (stats.state === 'up') {
      out.push(...await this.asked(stats));
      const byId = new Map(registry.accounts.filter((a) => isObject(a) && a.id).map((a) => [a.id, a]));
      for (const [account, reason] of Object.entries(stats.paused)) {
        out.push({ id: 'pause:' + account, kind: 'paused', account, title: `${byId.has(account) ? name(byId.get(account)) : account} 已暂停派活`,
          text: field(reason, 400) });
      }
      out.push(...stats.alerts.filter((a) => a.kind === 'backend').map((a) => ({ id: 'alert:backend', kind: 'backend', title: '后台任务停摆了', text: a.message, at: a.at })));
    } else if (stats.state === 'down') {
      const reason = this.downReason();
      if (reason && !this.starting) out.push({ id: 'scheduler', kind: 'scheduler', title: '调度程序停下了，自动拉起没成功', text: reason });
    }
    return out;
  }

  /** 主窗转来的问题，加上主窗已经不在、没别人能答的那些。 */
  async asked(stats) {
    const out = [], tasks = new Map(stats.tasks.map((t) => [t.id, t])), asked = new Map();
    for (const item of await this.call('inbox', { forUser: true })) {
      if (item.kind === 'permission') { if (!asked.has(item.task)) asked.set(item.task, '主窗请你来定'); }
      else out.push({ id: `note:${item.id}`, kind: 'note', note: item.id, task: item.task, title: item.name, text: field(item.summary, 600), at: item.at });
    }
    const alone = [...tasks.values()].filter((t) => t.status.code === 'permission' && !asked.has(t.id));
    if (alone.length) {
      const targets = await this.targets();
      if (targets) {
        const live = new Set([...targets.values()].map((i) => i.session));
        for (const t of alone) if (!live.has(t.parent)) asked.set(t.id, '主窗已经不在，只能你来定');
      }
    }
    for (const [task, why] of asked) {
      let detail;
      try { detail = await this.call('show', { task }); } catch (error) {
        if (error instanceof SchedulerError) continue;
        throw error;
      }
      for (const p of detail.permissions || []) {
        out.push({ id: 'ask:' + p.id, kind: 'ask', task, title: detail.name, why, at: p.at, ask: question(p), parentName: field(detail.parentName, 108) });
      }
    }
    return out;
  }
}

// 启动调度时用的 PATH。调度对 PATH 记指纹，这里要和中控台从桌面启动时拿到的一样（系统 + 用户两段），
// 不能带上装插件那个终端里多出来的目录。
export async function loginPath(env = process.env) {
  if (process.platform !== 'win32') return env;
  const reg = path.join(env.SystemRoot || env.SYSTEMROOT || 'C:/Windows', 'System32', 'reg.exe');
  const read = async (key) => {
    try {
      const done = await run(reg, ['query', key, '/v', 'Path'], { timeout: 5000 });
      return /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(done.stdout)?.[1].trim() || '';
    } catch { return ''; }
  };
  const parts = [await read('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'), await read('HKCU\\Environment')]
    .filter(Boolean).join(';');
  if (!parts) return env;
  const upper = new Map(Object.entries(env).map(([k, v]) => [k.toUpperCase(), v]));
  const expanded = parts.replace(/%([^%;]+)%/g, (whole, name) => upper.get(name.toUpperCase()) ?? whole);
  return { ...Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== 'PATH')), Path: expanded };
}
