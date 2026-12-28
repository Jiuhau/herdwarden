// 派活看板：用户在「派活」页排的分工。只有这个页面写得了这份文件，AI 的工具和命令行只能读。
// 怎么读、怎么挑人全部用管家的 src/dispatch-board.mjs，这里只管存、算实际情况、把字换成人话。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { field, isObject, loadRegistry, UserError } from './util.mjs';
import { SchedulerError } from './tasks.mjs';

const LEVELS = ['easy', 'normal', 'hard'];
const MODE = { auto: '自动', named: '点名才用', off: '停用' };

export class Board {
  constructor(settings, tasks) {
    this.settings = settings;
    this.tasks = tasks;
  }

  get file() { return this.settings.board; }
  get lib() { return this.settings.dispatchBoard; }

  /** 这一刻文件是什么样：换了就说明别的页面改过。 */
  stamp() {
    try { const s = fs.statSync(this.file); return `${Math.round(s.mtimeMs)}.${s.size}`; } catch { return 'none'; }
  }

  read() {
    const got = this.lib.readBoard(this.file);
    // 没有看板文件时哪类都是「没写」，不是「写明空的」：前者按默认分工，后者谁都不派
    return { rev: this.stamp(), problems: got.problems, broken: got.broken, lanes: this.lib.lanesOf(got.board),
      global: stepsOnly(got.board?.global), windows: Object.fromEntries(Object.entries(got.board?.windows ?? {}).map(([id, w]) =>
        [id, { name: w.name, until: w.until, ...stepsOnly(w) }])), raw: got.board };
  }

  /** 存一份。rev 对不上说明另一个页面先存过，不悄悄盖掉。 */
  save({ rev, board }) {
    if (typeof rev !== 'string') throw new UserError('没带上这份看板是什么时候读的，刷新一下再改');
    if (rev !== this.stamp()) throw new UserError('另一个页面刚改过看板，已经重新读了一份，请再改一次');
    const checked = this.lib.parseBoard({ version: this.lib.BOARD_VERSION, ...(isObject(board) ? board : {}) });
    if (checked.broken) throw new UserError('这份设置存不了：' + (checked.problems[0] ?? '内容不对'));
    // 用 toJson 写：没排过的不写进文件，免得把「没写」存成「写明空的」
    const text = JSON.stringify(this.lib.toJson(checked.board), null, 2);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, this.file);
    return { ok: true, rev: this.stamp(), problems: checked.problems };
  }

  // ---- 给页面看的 ----

  /** 名单里每个号现在什么样：额度各周期剩多少、多久重置、多久前读的，读不到就说读不到。 */
  pool(options, running) {
    const { quotaLine } = this.settings.selection;
    const clients = new Map(loadRegistry(this.settings.registry).clients.filter(isObject).map((c) => [c.id, c]));
    return [...options.values()].map((o) => {
      const q = o.quota ?? { windows: [] };
      return { account: o.account, client: o.client, vendor: field(clients.get(o.client)?.label) || o.client, label: field(o.label) || o.account,
        mode: o.permission ?? null, modeText: MODE[o.permission] ?? '', available: o.available !== false, blocked: field(o.blocked, 200),
        running: running.get(o.account) ?? 0,
        // 读不到就写读不到和原因，不显示 0
        windows: (q.windows ?? []).map((w) => ({ key: w.key ?? null, label: field(w.label, 20), state: w.state ?? 'unknown',
          left: w.state === 'known' && Number.isFinite(w.remainingPercent) ? Math.floor(w.remainingPercent) : null,
          unlimited: w.state === 'unlimited', resetsAt: Number.isFinite(w.resetsAt) ? w.resetsAt : null })),
        // 快重置、额度还多的号，并行时先接；说法由页面写
        useFirst: Boolean(o.hint?.use_first),
        observedAt: Number.isFinite(q.observedAt) ? q.observedAt : null,
        quotaText: field(quotaLine(q), 600) };
    });
  }

  /** 每类活现在真实的样子：在跑哪几个、排队的在等什么。原因用调度已有的，不在页面另猜。 */
  liveLanes(tasks, lanes, laneOf) {
    const live = Object.fromEntries(lanes.map((l) => [l.id, { running: [], queued: [] }]));
    for (const t of tasks) {
      const lane = live[laneOf(t.category)];
      if (!lane) continue;
      const row = { id: t.id, name: field(t.name, 120), account: t.account, client: t.client, parent: t.parent, parentName: field(t.parentName, 120),
        statusText: field(t.status?.label, 120), waitingFor: field(t.status?.held || t.status?.waitingFor, 200) };
      if (t.status?.code === 'running' || t.status?.code === 'permission' || t.status?.code === 'unverified') lane.running.push(row);
      else if (t.status?.code === 'queued') lane.queued.push(row);
    }
    return live;
  }

  /** 这个主窗、这类活、这种难度现在会派给谁，被跳过的写为什么。 */
  advice(parent, options, saved, live) {
    const level = (lane, running) => (difficulty) => {
      const got = this.lib.candidates({ category: lane, difficulty, parent, options, board: saved.raw, settings: this.settings.scheduler, now: Date.now(), running });
      return [difficulty, { list: got.list.map((x) => ({ account: x.account, step: x.step, model: x.model, effort: x.effort })),
        skipped: got.skipped.map((s) => ({ account: s.account, step: s.step, why: field(s.why, 200), full: Boolean(s.full) })) }];
    };
    return Object.fromEntries(saved.lanes.map(({ id }) => {
      const running = {};
      for (const t of live[id].running) running[t.account] = (running[t.account] ?? 0) + 1;
      return [id, Object.fromEntries(LEVELS.map(level(id, running)))];
    }));
  }

  /**
   * 「谁来派」列哪些：现在还开着的主窗，加上自己有设置、又没过期的。
   * live 是现在开着的会话编号；读不到（null）就照原来的做法按任务列，别变成空的。
   */
  windowList(tasks, saved, live = null, now = Date.now()) {
    const seen = new Map();
    for (const t of tasks) {
      if (!t.parent) continue;
      if (live && !live.has(t.parent)) continue; // 窗口已经关了，不再列
      const old = seen.get(t.parent);
      if (!old || (t.createdAt ?? 0) > old.at) seen.set(t.parent, { id: t.parent, name: field(t.parentName, 120) || t.parent, at: t.createdAt ?? 0, live: true });
    }
    for (const [id, own] of Object.entries(saved)) {
      if (seen.has(id)) continue;
      if (own.until !== null && Date.parse(own.until) <= now) continue; // 设置过期了，跟全局，不用再列
      seen.set(id, { id, name: field(own.name, 120) || id, at: 0, live: false });
    }
    return [...seen.values()].sort((a, b) => b.at - a.at).slice(0, 20)
      .map((w) => ({ ...w, own: Object.hasOwn(saved, w.id), until: saved[w.id]?.until ?? null }));
  }

  /** 现在还开着的主窗（按会话编号）。读不到就回 null，照原来的做法列，别把清单变成空的。 */
  async liveParents() {
    try {
      const targets = await this.tasks.targets?.();
      return targets ? new Set([...targets.values()].map((i) => i.session).filter(Boolean)) : null;
    } catch { return null; }
  }

  async snapshot({ window: picked = null } = {}) {
    const saved = this.read();
    let options = [], tasks = [], error = '';
    try {
      options = await this.tasks.call('options', {});
      tasks = await this.tasks.call('list', { limit: 100 });
    } catch (e) {
      if (!(e instanceof SchedulerError)) throw e;
      error = e.message;
    }
    const running = new Map();
    for (const t of tasks) if (t.status?.code === 'running') running.set(t.account, (running.get(t.account) ?? 0) + 1);
    const live = this.liveLanes(tasks, saved.lanes, (category) => this.lib.laneOf(category, this.settings.scheduler, saved.raw));
    return { ok: true, error, rev: saved.rev, problems: saved.problems, broken: saved.broken, hasBoard: Boolean(saved.raw),
      lanes: saved.lanes, global: saved.global, windows: saved.windows, windowList: this.windowList(tasks, saved.windows, await this.liveParents()),
      live,
      // 没排过的，页面画这一份：用户一打开就看得到现在实际生效的分工
      defaults: Object.fromEntries(saved.lanes.map(({ id }) => [id, this.lib.defaultSteps(id, options, this.settings.scheduler)])),
      advice: this.advice(picked, options, saved, live), pool: this.pool(new Map(options.map((o) => [o.account, o])), running) };
  }
}

/** 一层设置里页面要的那几样：排过的步骤和接力。没排过的不列。 */
function stepsOnly(side) {
  return { lanes: Object.fromEntries(Object.entries(side?.lanes ?? {}).filter(([, l]) => l.steps).map(([id, l]) => [id, { steps: l.steps }])), relay: side?.relay ?? null };
}

/** 看板文件和 config.json 同级。 */
export const boardFile = (home) => path.join(home, 'board.json');
/** 只用于测试对比：同一份内容算出同一个指纹。 */
export const digest = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);
