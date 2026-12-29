// 调度核心：纯规则，没有 AI。派活、插话、停、续、收件箱、拒绝记录、重启核对、接管准备。
import { reviewConfig, reviewOptions, reviewPrompt, parseReview, fixPrompt, active, waiting as reviewWaiting, stateOf, saveReview, summaryOf } from './cross-review.mjs';
import { Schedules } from './cron.mjs';
import fs from 'node:fs';
import { verifyQuotaConsent, verifyNamedModel, claimQuotaConsent, registry } from './shared.mjs';
import { subagentsOf } from './subagents.mjs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { eligibleForRecommendation, quotaLine, recommendedClients } from './dispatch-policy.mjs';
import { candidates, createBoardReader, keyOf, laneOf, laneSetting, lanesOf, matchedLane, relaySettings } from '../../src/dispatch-board.mjs';
import { Accounts, Rejected, clientOfSession, pwsh } from './accounts.mjs';
import { adapters, TIERS, TIER_LABEL } from './adapters.mjs';
import { ensureDeviceServer } from './device-server.mjs';
import { autoRestart, dismissLast, readState, restartAlert } from './guard.mjs';
import { RuntimeClient, lock } from './runtime-client.mjs';
import { historySince, replySince } from './history.mjs';
import { compare } from './manifest.mjs';
import { NullNotifier, Outbox } from './notify.mjs';
import { toMarkdown } from './export.mjs';
import { judge, PROTOCOL } from './judge.mjs';
import { CAUSES, EXTERNAL, VERDICTS, WHYS, outcomeFacts, outcomeList, outcomeStats, reworksOf } from './outcomes.mjs';
import { Line, lineBlocked, lineOf, vmReady } from './line.mjs';
import { REASON, Store, statusOf } from './store.mjs';
import { reminderSettings, bandOf, bucketOf, claimHook, hookBucket, hooked, recordUsage, redlineNotice, startNotice, cleanupNotice } from './context.mjs';
import { switchOn } from './switches.mjs';
import { agreeCommand, heldClients } from '../../src/multi-account.mjs';
import { avoided, suggested, wasteNote } from '../../src/selection.mjs';
import { DIFFICULTIES, DIFFICULTY_HELP, harder, isDifficulty, tooWeak } from '../../src/difficulty.mjs';
import { olderShell, oldShellNote } from '../../window/bin/dispatch-retired.mjs';
import { reliable, threshold, soon, localTime, firstReset } from '../../src/relay-quota.mjs';
import { relayHistory, relayNote, redact } from '../../src/relay-note.mjs';
import { agentOf } from '../../src/agents/index.mjs';
import { startPatrol } from './patrol.mjs';

const SCAN = path.join(import.meta.dirname, '..', 'scan-blocks.mjs');

const exec = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
const overlap = (a, b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
const pathsOf = (task) => JSON.parse(task.paths).map(norm), devicesOf = (task) => JSON.parse(task.devices);
const backgroundCount = snap => snap.backgroundWork?.runningCount ?? snap.backgroundWork?.count ?? 0;
const CONTINUE_GRACE = 30_000, BACKGROUND_NOTICE = 600_000;
const CONTINUE_MARK = '【续接】', MAX_CONTINUE = 5, MAX_REMIND_TRIES = 5;
const MAYBE_PROMPTED = '可能经过加提示词的中转';
// 底座在登记命令之前就拒掉的：确定没送到，什么都没发生。别的报错都可能已经送到，一律当「不知道」去核
const DENIED = new Set(['INCOMPATIBLE', 'STARTING', 'AUTH']);
// 没等到回执时怎么跟主窗说：没发出去的不用核对，发了没回应的才说不准。checking 是说不准时的下文
const unheard = (e, why, checking) => e.code === 'UNREACHED' ? `没发到底座（${why}）。先别重说：接回来会接着处理，没办成的发消息告诉你`
  : `${e.code === 'TIMEOUT' ? `发给底座了，但等超时了（${why}）` : `没收到底座的回执（${why}）`}，${checking}`;
const MAX_DROPS = 5; // 同一轮连着被底座拒这么多次就不再试
const need = (v, what) => { if (typeof v !== 'string' || !v.trim()) throw new Rejected('MISSING', `缺少${what}`); return v.trim(); };
const brief = (s, n = 200) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const whyOf = (v) => { if (v === undefined || v === null || v === '') return null; if (!WHYS.includes(v)) throw new Rejected('OUTCOME', `原因只能是 ${WHYS.join('、')}`); return v; };
const remind = (id) => `没写为什么，这次返工先记「未说明」。补一下：outcome（action:set，task:${id.slice(0, 8)}，cause:${WHYS.filter((w) => w !== 'unspecified').join('|')}）`;

// 没写的不进请求指纹：旧请求重试时还对得上
const difficultyOf = (input) => ({ ...(input.difficulty ? { difficulty: input.difficulty } : {}), ...(input.allowMisfit === true ? { allowMisfit: true } : {}) });
// 新版工具漏填就退回；旧版工具传不了这一项，放行，返回要写进回执的提醒
const needDifficulty = (spec, shell) => {
  if (spec.difficulty) return null;
  if (!olderShell(shell, 2)) throw new Rejected('MISSING', `派活必须写明难度 difficulty：${DIFFICULTY_HELP}`);
  return oldShellNote('没做难度校验');
};

export class Scheduler {
  engine = null;
  #ready = false;
  #buffer = [];
  #retryTimers = new Map();
  #blocked = new Set(); #bad = null; #reloadSince = 0; #reloadAccounts = []; #reloading = false; #reloadTimer = null;
  #locks = new Map(); #timer = null; #scan = null; #restarts = []; #closing = false; #release = new Map(); #terminal = new Map(); #touched = new Map(); #empty = new Map(); #idle = new Map(); #pumping = Promise.resolve();
  #lineTimer = null; #memoryTimer = null; #lowMemory = null; #patrol = null; #sampling = null; #late = new Map(); #peeked = new Map(); #over = new Map(); #doubts = new Map(); #doubted = new Set(); #cleanAt = new Map();
  #commands = new Map();
  #alerts = new Map(); #unreminded = new Map(); #ticking = false; #reviving = false; #gaveUp = false; #downAt = 0; #checking = false; guarded = false;

  constructor(settings, { notifier = new NullNotifier(), now = Date.now, freeMemoryMB, listModels, readQuotaUser, quotaConsentRoot, env = process.env, log = () => {}, onFatal = () => {} } = {}) {
    Object.assign(this, { settings, notifier, now, env, log, onFatal, readQuotaUser, quotaConsentRoot });
    this.freeMemoryMB = freeMemoryMB ?? (() => { const b = os.freemem(); return Number.isFinite(b) && b >= 0 ? Math.floor(b / 1_048_576) : null; });
    this.unlock = lock(settings, 'scheduler');
    try {
      this.store = new Store(settings.db, { now });
      this.schedules = new Schedules(this, { lineFor: a => this.#line(a), unloaded: this.#unloaded });
    }
    catch (e) { this.store?.close(); this.unlock(); throw e; }
    this.outbox = new Outbox({ store: this.store, notifier, settings, now, log, transfer: (x) => this.transfer(x), clientOf: (id) => this.#clientOf(id) });
    this.accounts = new Accounts(settings, { now, listModels });
    this.accounts.onModels = () => { this.pump(); };
    // 派活看板：页面随时会改，每次用都看一眼文件变没变；读不出来照原来的分工派
    this.readBoard = settings.board ? createBoardReader(settings.board) : () => ({ board: null, problems: [], broken: false });
    // 每条登记的专线各记各的状态
    this.lines = new Map(settings.lines.map((spec) => [spec, new Line({ name: spec.name, probe: () => vmReady({ port: spec.port }), need: spec.stable ?? settings.lineStableCount })]));
  }
  #statusOpts() { return { now: this.now(), verifyMs: this.settings.verifyTimeoutMs, quietMs: this.settings.quietMinutes * 60_000, backendUp: !!this.engine?.up, heldBy: (task) => { const line = this.#line(task); return line && (line.down || this.now() < this.#lineRetryAt(task.id)) ? line.name : null; } }; }

  // ---- 出错隔离和报警 ----
  // 同一种问题合成一条，记次数和最近一次的时间。意外错误留 24 小时，其余等情况恢复就撤。
  #alert(kind, message) {
    const key = kind + '|' + message, old = this.#alerts.get(key);
    this.#alerts.delete(key); this.#alerts.set(key, { kind, message, count: (old?.count ?? 0) + 1, at: this.now() });
    if (this.#alerts.size > 50) this.#alerts.delete(this.#alerts.keys().next().value);
    return old?.count ?? 0;
  }
  // 后台某一步出了意外：只记下来，别的任务照常。顺带确认记账库还好，坏了才整个退出。
  fault(what, e) {
    const times = this.#alert('error', `${what}：${brief(e?.message ?? e)}`);
    if (times < 3 || times % 100 === 0) this.log(`${what}：${e?.stack ?? e}`);
    this.#checkCore();
  }
  // 上下文提醒没送到：按任务各记各的，谁恢复就撤谁的，不走上面的 24 小时。
  // 底座因为名单坏了或待更新才拒收的记下 stale，状况好了就撤；我们这边看不出拒收原因的不算，免得它还在拒收就撤了
  #remindFailed(task, e) {
    const old = this.#unreminded.get(task.id), count = old?.agent === task.agent_id ? old.count + 1 : 1;
    if (e?.code === 'INCOMPATIBLE') { try { this.plan(); } catch {} }
    this.#unreminded.set(task.id, { agent: task.agent_id, account: task.account, client: task.client, message: `上下文提醒没送到，下次巡检再试：${brief(e?.message ?? e)}`, count, at: this.now(),
      stale: e?.code === 'INCOMPATIBLE' && this.#refusing(task.account) });
    if (count < 3) this.log(`上下文提醒没送到 ${task.name}：${e?.stack ?? e}`);
    this.#checkCore();
  }
  #refusing(account) { return !!this.accounts.registryProblem || this.#blocked.has(account); }
  // 还没恢复的，同样的话合成一条。这一轮结束、换了会话、关了提醒的都不用再提醒；送到了、回到线下、在写续接的由 #remind 撤
  #reminderAlerts() {
    const list = new Map();
    for (const [id, a] of this.#unreminded) {
      if (this.store.openRun(id)?.agent !== a.agent || !switchOn(this.settings, 'auto-continue', undefined, a.client) || (a.stale && !this.#refusing(a.account))) { this.#unreminded.delete(id); continue; }
      const same = list.get(a.message);
      list.set(a.message, { kind: 'reminder', message: a.message, count: (same?.count ?? 0) + a.count, at: Math.max(same?.at ?? 0, a.at) });
    }
    return [...list.values()];
  }
  async #checkCore() {
    if (this.#checking || this.#closing) return;
    this.#checking = true;
    try {
      if (!this.store.probe()) return;
      await sleep(2000);
      const bad = !this.#closing && this.store.probe();
      if (bad) this.onFatal('记账库写不了：' + bad);
    } finally { this.#checking = false; }
  }

  // 同一任务的操作一个个来，免得插话、停止和收尾互相踩
  #lock(id, fn) {
    const next = (this.#locks.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.#locks.set(id, next);
    next.catch(() => {}).finally(() => { if (this.#locks.get(id) === next) this.#locks.delete(id); });
    return next;
  }

  async start() {
    for (const t of this.store.queued()) if (this.store.lineWaiting(t.id)) this.#line(t)?.block();
    await ensureDeviceServer(this.settings, this.log);
    await this.#startEngine();
    await this.#attach();
    this.outbox.sweep();
    try { this.options(); } catch (e) { this.fault('列可用名单出错', e); } // 先把要现问的模型清单读起来
    this.#timer = setInterval(() => this.tick().catch((e) => this.fault('巡检出错', e)), this.settings.tickMs ?? 10_000);
    if (this.lines.size) this.#lineTimer = setInterval(() => {
      this.#sampling ??= this.#lineTick().catch((e) => this.fault('查线路出错', e)).finally(() => { this.#sampling = null; });
    }, this.settings.lineCheckMs);
    if ((this.settings.minFreeMemoryMB ?? 0) > 0 && (this.settings.memoryCheckMs ?? 0) > 0) this.#memoryTimer = setInterval(() => {
      if (this.#closing || !this.#ready) return;
      if (this.#lowMemory || this.store.queued().length) this.pump();
    }, this.settings.memoryCheckMs);
    if (this.settings.scanBlocksMs) {
      const look = () => this.scanBlocks().catch((e) => this.log('找官方拦截记录出错：' + e.message));
      this.#scan = setInterval(look, this.settings.scanBlocksMs); setTimeout(look, 30_000).unref();
    }
    if (this.settings.patrolMs) this.#patrol = startPatrol(this.settings, this.log);
    this.pump();
    return this;
  }
  async #startEngine() {
    const engine = new RuntimeClient(this.settings, { env: this.env });
    engine.on('stream', (agent, e) => { try { if (!this.#ready) this.#buffer.push([agent, e]); else this.#onStream(agent, e); } catch (x) { this.fault('处理任务消息出错', x); } });
    engine.on('down', (why) => this.#onDown(why).catch((e) => this.fault('处理后台掉线出错', e)));
    await engine.start();
    this.engine = engine;
    try {
      const bad = await engine.call('verify');
      if (bad.length) throw Object.assign(new Error(bad.join('、')), { code: 'SELF_CHECK' });
      this.plan();
    } catch (e) { engine.detach(); throw e; }
  }

  get closing() { return this.#closing; }
  async restartPlan({ instance, protocol, paseoVersion, paseoPort, paseoDir }) {
    if (!this.engine?.up || !this.#ready || instance !== this.settings.instance || protocol !== this.engine.manifest.protocol)
      throw new Rejected('INCOMPATIBLE', '底座未就绪或协议、数据目录不符');
    const plan = this.plan();
    for (const [key,value] of Object.entries({ paseoVersion, paseoPort, paseoDir })) {
      if (value !== this.settings[key]) { plan.reasons.push(key); plan.action = 'drain'; }
    }
    plan.target = paseoVersion;
    plan.bad.push(...await this.engine.call('verify'));
    if (this.accounts.registryProblem) plan.bad.push(this.accounts.registryProblem);
    if (plan.bad.length) plan.action = 'blocked';
    return plan;
  }
  plan() {
    const data = this.accounts.registry();
    const plan = compare(this.settings, this.engine.manifest, this.accounts.usable(data), data, this.env);
    this.#blocked = new Set(plan.bad.length || plan.reasons.length ? this.engine.accounts.map(a => a.id) : plan.changed);
    this.#bad = plan.bad.length ? brief(plan.bad.join('；'), 160) : null; // 自检没过的原因
    if (!plan.bad.length && !plan.reasons.length && plan.changed.length) {
      if (!this.#reloadSince) this.#reloadSince = this.now();
      this.#reloadAccounts = [...plan.changed];
    } else {
      this.#reloadSince = 0;
      this.#reloadAccounts = [];
    }
    return { ...plan, affected: this.store.openRuns().map(r => r.task) };
  }
  #reloadDraining() {
    if (!this.#reloadSince || !this.#reloadAccounts.length) return false;
    const delay = this.settings.reloadDrainDelayMs ?? 300_000;
    return delay >= 0 && this.now() - this.#reloadSince >= delay;
  }
  // 名单里有、后台现在却派不了的原因。换底座和账号新不新是两回事，分开说
  #unloaded = (id) => !this.engine ? null
    : !this.engine.accounts.some((a) => a.id === id) ? '还没接进后台（新登记的，或接入刚修好），等在跑的任务结束后生效'
    : this.#blocked.has(id) ? this.#bad ? `底座自检没过，不是账号的问题：${this.#bad}。修好之前哪个号都派不了` : `在等${this.#baseStale()}，不是账号的问题。在跑的任务结束、底座换好后就能派` : null;

  async #attach() {
    await this.recover();
    for (const [agent, event] of this.#buffer.splice(0)) this.#onStream(agent, event);
    this.#ready = true;
    for (const run of this.store.all('SELECT * FROM runs WHERE retry_at IS NOT NULL')) this.#schedule(run);
    // 做完后进程还没收的才排定时器。换过底座的早就清场了，收过的不再收
    for (const { task, ended_at } of this.store.all(`SELECT task,ended_at FROM runs r WHERE end_reason='done' AND generation=? AND n=(SELECT MAX(n) FROM runs WHERE task=r.task)
      AND NOT EXISTS(SELECT 1 FROM events e WHERE e.task=r.task AND e.kind='processes-cleared' AND json_extract(e.data,'$.left')=0 AND e.at>=r.ended_at)`, this.engine.generation))
      if (!this.store.takenOver(task)) this.#releaseLater(task, ended_at);
  }

  async stop({ force = false, detach = false } = {}) {
    const open = this.store.openRuns();
    if (!detach && !force && (!this.#ready || !this.engine?.up || this.#locks.size))
      throw new Rejected('BUSY', '仍在对账或提交操作，请稍后再停');
    if (!detach && !force && (open.length || this.store.get('SELECT 1 FROM runs WHERE retry_at IS NOT NULL'))) throw new Rejected('BUSY', `还有 ${open.length} 个任务在跑，确认要停请加 force`);
    this.#closing = true;
    clearInterval(this.#timer); clearInterval(this.#scan); clearInterval(this.#lineTimer); clearInterval(this.#memoryTimer); clearTimeout(this.#reloadTimer); this.#reloadTimer = null; this.#patrol?.stop();
    for (const t of this.#release.values()) clearTimeout(t);
    for (const t of this.#retryTimers.values()) clearTimeout(t);
    while (this.#ticking || this.#reviving || this.#reloading) await sleep(25);
    await Promise.allSettled(this.schedules.wake.active.values());
    await this.#sampling;
    await this.#pumping;
    await Promise.allSettled([...this.#locks.values()]);
    await this.outbox.close();
    if (detach) {
      this.engine?.detach();
      this.store.close();
      this.unlock();
      return;
    }
    this.store.run('UPDATE runs SET retry_at=NULL WHERE retry_at IS NOT NULL');
    for (const run of open) await this.stopTask({ task: run.task, why: '调度程序正常关闭' }).catch((e) => this.log(e.message));
    await this.engine?.stop();
    await Promise.allSettled([...this.#locks.values()]);
    this.store.close(); this.unlock();
  }

  // ---- 派活 ----
  // 只合并认得的标签和旧代号，陌生类别仍按原名查，避免把无关的活都算进 other。
  #categoryFilter(category) {
    if (!category) return null;
    const { board } = this.#board();
    const key = (value) => matchedLane(value, this.settings, board) ?? (keyOf(value) === 'dev' ? 'other' : keyOf(value));
    const target = key(category);
    return (value) => key(value) === target;
  }

  options({ category } = {}) {
    const stats = category ? this.outcomeStats({ category }) : [];
    return this.accounts.options({ category, paused: this.store.paused(), refusals: (client, model, cat) => {
      const rows = this.refusalStats({ client, model, category: cat });
      return rows.length ? rows : null;
    }, outcomes: (client, model) => {
      const rows = stats.filter((r) => r.client === client && r.model === model), ability = rows.reduce((n, r) => n + r.ability, 0);
      return ability ? { ability, judged: rows.reduce((n, r) => n + r.judged, 0), raiseEffort: rows.filter((r) => r.raiseEffort).map((r) => r.effort) } : null;
    }, unloaded: this.#unloaded });
  }

  // ---- 派活看板 ----
  // 看板读不出来只记一条报警，派活照常
  #board() {
    try { return this.readBoard(); } catch (e) { return { board: null, problems: ['看板读出错：' + brief(e.message, 120)], broken: true }; }
  }
  #boardAlerts() {
    const { problems } = this.#board();
    return problems.map((message) => ({ kind: 'board', message: '派活看板：' + message, count: 1, at: this.now() }));
  }
  // 这个主窗的续接链（新的在前）：换窗之后还认得出前任窗口在看板上的设置
  #parentChain(parent) {
    const chain = [], seen = new Set();
    for (let id = parent; id && !seen.has(id) && chain.length < 10;) {
      seen.add(id); chain.push(id);
      const row = this.store.get("SELECT data FROM events WHERE kind='transferred' AND json_extract(data,'$.to')=? ORDER BY seq DESC LIMIT 1", id);
      if (!row) break;
      try { id = JSON.parse(row.data).from; } catch { break; }
    }
    return chain;
  }
  // 这类活现在每个号在跑几个，不分主窗。except 是正要定号的那个任务，不算它自己
  #runningIn(category, board, except = null) {
    const laneNow = (c) => laneOf(c, this.settings, board), lane = laneNow(category), count = {};
    for (const { task: id } of this.store.openRuns()) {
      const t = this.store.task(id);
      if (t && t.id !== except && laneNow(t.category) === lane) count[t.account] = (count[t.account] ?? 0) + 1;
    }
    return count;
  }
  // 只过滤后台任务。窗口巡查仍取原始额度，按自己的交接线判断。
  #lowAccounts = new Map();
  #below(parent) {
    const policy = relaySettings({ board: this.#board().board, parent: this.#parentChain(parent), now: this.now(), background: true });
    return policy.on && switchOn(this.settings, 'auto-switch') ? policy.startBelow : 0;
  }
  #low(account, quota, below) {
    const now = this.now();
    // 真耗尽仍由客户端上报，不能再插话覆盖本轮的耗尽信号。
    if (!below || quota?.state !== 'ok' || !reliable(quota, now)) return null;
    const key = account + ':' + below, last = this.#lowAccounts.get(key);
    const low = threshold(quota, now, below);
    // 同一额度周期内回升一两个百分点可能只是读数波动。重置后的新读数立即生效。
    if (!low && last && (!last.at || quota.observedAt < last.at) && threshold(quota, now, Math.min(100, below + 2))) return last;
    if (low) this.#lowAccounts.set(key, low);
    else this.#lowAccounts.delete(key);
    return low;
  }
  #backgroundRows(rows, parent) {
    const below = this.#below(parent);
    return rows.map(o => {
      const low = this.#low(o.account, o.quota, below);
      return low && o.available ? { ...o, available: false, blocked: `额度已到后台交接线（${below}%）`, low } : o;
    });
  }
  #early(task, quota) {
    if (task.review_of || (task.chosen_by === 'user' && /指定$/.test(task.pick_how ?? ''))) return null;
    return !!this.#low(task.account, quota, this.#below(task.parent));
  }
  // 照看板，这个主窗的这类活现在依次能派给谁
  #advice({ category, difficulty = null, parent = null, exclude = [], options = null, except = null } = {}) {
    const { board, problems, broken } = this.#board();
    const rows = this.#backgroundRows(options ?? this.options({ category }), parent);
    const got = candidates({ category, difficulty, parent: this.#parentChain(parent), exclude, options: rows, board, settings: this.settings, now: this.now(), running: this.#runningIn(category, board, except) });
    return { ...got, board, problems, broken, options: rows };
  }
  /** 中控台和派活工具问「这类活现在推荐谁」。看板没有、读坏了就按原来的分工答。 */
  boardAdvice({ category, difficulty = null, parent = null } = {}) {
    const a = this.#advice({ category, difficulty, parent });
    const clients = [...new Set(a.list.map((x) => x.client))];
    const ruled = a.scope !== 'default'; // 这类活用户真排过，才按看板答；没排过照原来的分工答
    return { lane: a.lane, laneLabel: a.laneName, lanes: lanesOf(a.board).map(({ name, note }) => ({ name, note })), hasBoard: a.hasBoard, scope: a.scope, emptied: a.emptied,
      recommended: ruled ? clients : recommendedClients(this.settings, category, a.options, a.board),
      order: a.list, skipped: a.skipped, problems: a.problems,
      note: !ruled ? (this.settings.categoryClientNote ?? null)
        : a.emptied ? `你在看板上把「${a.laneName}」清空了，这类活现在谁都不派`
        : `这类活归「${a.laneName}」，顺序来自中控台「派活」页的看板${a.scope === 'window' ? '（本窗自己的设置）' : ''}` };
  }
  // 类别对不上任何标签、归到了「其余的活」，而用户自己建过标签：提醒一句有哪些
  #laneNote(category, board) {
    const lanes = lanesOf(board);
    if (matchedLane(category, this.settings, board) || !lanes.some((l) => l.id.startsWith('c-'))) return null;
    return `「${brief(category, 20)}」对不上看板上的任何一类，归到了「${lanes.at(-1).name}」。有这些类：${lanes.map((l) => l.name + (l.note ? `（${l.note}）` : '')).join('、')}。有更贴切的，还在排队就用 reassign 把 category 改成它的名字`;
  }
  // 标了先派的号没选上，提醒一句不用就浪费了。用户排过的只看同一步里的：步骤先后不因为快重置改变
  #wasteNote(advice, picked, tried) {
    const row = (id) => advice.options.find((o) => o.account === id);
    if (wasteNote(row(picked.account))) return null;
    const step = advice.scope === 'default' ? null : advice.list.find((x) => x.account === picked.account)?.step;
    if (step === undefined) return null;
    const missed = advice.list.find((x) => !tried.has(x.account) && (step === null || x.step === step) && wasteNote(row(x.account)));
    return missed ? wasteNote(row(missed.account)) : null;
  }
  // 派的号合不合看板。返回要写进回执的提醒，不合又没有用户当次点名的直接退回
  #boardVerdict(advice, spec, picked, retry = null) {
    const named = spec.chosenBy === 'user' && spec.userQuote;
    const tried = this.#triedAccounts(retry?.retryOf);
    const waste = named ? null : this.#wasteNote(advice, picked, tried);
    // 这类活用户没排过（没看板，或看板里缺这一类）就完全照原来走：只在回执里提醒客户端分工，不退回。
    // 不这样的话，用户只排了一类，别的类就谁都派不了。
    if (!advice.hasBoard || advice.scope === 'default') return waste;
    const where = `「${advice.laneName}」这类活`, who = (x) => [x.account, x.model, x.effort].filter((v) => v && v !== 'none').join('/');
    // 换人重派的，前面已经派过的号不再挡着后面的
    const open = advice.list.filter((x) => x.account === picked.account || !tried.has(x.account)), full = advice.skipped.filter((x) => x.full);
    const best = open.filter((x) => x.step === open[0].step);
    const now = advice.emptied ? '你在看板上把这类活清空了，现在谁都不派'
      : open.length ? `现在该给 ${best.map(who).join(' 或 ')}`
      : full.length ? `能接的都满了，派给 ${full.map((x) => x.account).join(' 或 ')} 会排队，空出来自动开跑` : '这类活现在没有能用的号';
    const back = (why, how) => { throw new Rejected('BOARD', `按派活看板，${where}${why}。${now}。${how}用户当次点名要用的，chosen_by 填 user 并附他一句原话`,
      suggested(advice.options).filter((o) => [...best, ...(open.length ? [] : full)].some((x) => x.account === o.account))); };
    const hit = open.find((x) => x.account === picked.account);
    if (!hit) {
      // 同一个号换了型号重派：原来那个型号拒绝过、这个型号没拒绝过，就不拿「拒绝过」拦它，别的条件照常判
      const swap = this.#boardAfterModelSwap(spec, picked, retry);
      if (swap?.hit) return `按派活看板，${where}原来那个型号拒绝过，这次换成 ${who(swap.hit)} 重派，已放行`;
      const skip = swap?.skip ?? advice.skipped.find((x) => x.account === picked.account);
      if (skip?.full && named) return `按派活看板，${picked.account} ${skip.why}，按用户点名等它空出来，到时自动开跑`;
      if (skip?.full && !open.length) return `按派活看板，${where}能接的都满了，先排队，谁先空出来就给谁做`;
      const why = skip?.why ?? '不在这张图里';
      if (named) return `按派活看板，${where}现在不用 ${picked.account}（${why}），这次按用户当次点名放行`;
      return back(`现在不用 ${picked.account}：${why}`, '要让它接这类活，在中控台「派活」页把它拖进来；');
    }
    if (hit.step !== open[0].step) {
      if (named) return `按派活看板，${where}现在该先给 ${best.map(who).join(' 或 ')}，这次按用户当次点名用 ${picked.account}，已放行`;
      return back(`还轮不到 ${picked.account}，前面有能用的`, '');
    }
    if (waste) return waste;
    if (hit !== open[0]) return `按派活看板，${where}这一步里该先给 ${who(open[0])}（额度多或手上活少），这次用的是 ${picked.account}，已放行`;
    return null;
  }
  // 没写账号时同家用哪个：照看板的先后，都满了就用满着的那个去排队
  #prefer(advice) { return [...advice.list, ...advice.skipped.filter((x) => x.full)].map((x) => x.account); }

  // ---- 轮到排队的任务时，照看板再定一次给谁 ----
  /**
   * 排队期间谁满、谁空、看板怎么排都可能变，开跑前再定一次。返回：
   *   {} 照现在的号开跑；{ to } 改给这个号；{ wait, label } 接着等和原因。
   * 只管还没开过会话的，续跑、续接、插话不走这里。用户点名的不换号，只等它空出来。
   */
  #seatOf(task) {
    if (task.review_of) return {}; // 开跑时重新核验，不能自动换回实现方
    const { board } = this.#board(), last = this.store.lastRun(task.id);
    if (!board || last?.message_id || last?.end_reason === 'continued') return {};
    const lane = laneOf(task.category, this.settings, board), parent = this.#parentChain(task.parent);
    if (laneSetting({ lane, parent, board, now: this.now() }).scope === 'default') return {};
    const exclude = [...this.#refusedAccounts(task.retry_of), ...this.#triedAccounts(task.retry_of)].filter((id) => id !== task.account);
    const options = this.accounts.options({ paused: this.store.paused(), unloaded: this.#unloaded });
    const { list, skipped, emptied, laneName } = this.#advice({ category: task.category, difficulty: task.difficulty, parent: task.parent, exclude, options, except: task.id });
    const own = skipped.find((x) => x.account === task.account), full = skipped.filter((x) => x.full), where = `「${laneName}」这类活`;
    if (task.chosen_by === 'user') return own?.full ? { label: '排队（满了）', wait: `${task.account} ${own.why}，等它空出来自动开跑` } : {};
    if (list.some((x) => x.account === task.account && x.step === list[0].step)) return {};
    const mine = options.find((o) => o.account === task.account);
    if (mine?.pending) return { label: '排队', wait: `在读 ${task.account} 的型号清单` };
    if (list.length) return { to: list[0], why: own?.why ?? '看板上该先给别的号' };
    if (full.length) return { label: '排队（都满了）', wait: `${where}能接的都满了（${full.map((x) => x.account).join('、')}），谁先空出来就给谁做` };
    // 一个能用的都没有。原来那个号自己也不能用的，照老办法退回主窗；只是看板不让它接的先等着，免得用户正改着看板就把活退了
    if (!mine?.available) return {};
    return { label: '排队（没有能用的号）', wait: emptied ? `你在看板上把「${laneName}」清空了，排上人就自动开跑` : `${where}现在没有能用的号${own ? `（${task.account}：${own.why}）` : ''}，有了自动开跑` };
  }
  // 返回 true 可以往下开跑，false 接着等
  #seat(id) {
    const task = this.store.task(id);
    if (!this.#pending(id)) return true; // 续跑等线路的、刚被撤掉的不归这里管，开跑前还会再核
    const seat = this.#seatOf(task);
    if (seat.wait) return false;
    if (!seat.to) return true;
    const route = this.accounts.registry().accounts.find((a) => a.id === seat.to.account)?.route ?? null;
    const from = [task.account, task.model, task.effort].filter(Boolean).join('/'), to = { ...seat.to, effort: seat.to.effort === 'none' ? null : seat.to.effort, route };
    this.store.tx(() => {
      this.#changeAccount(task, to);
      this.store.run('UPDATE tasks SET pick_how=? WHERE id=?', '排队时照看板换的号', id);
      this.store.event(id, 'board-moved', { from, to: [to.account, to.model, to.effort].filter(Boolean).join('/'), why: seat.why });
    });
    return true;
  }
  #seatHold(task) { try { const seat = this.#seatOf(task); return seat.wait ? seat : null; } catch { return null; } } // 名单这会儿读不出来就不写原因

  // 旧版工具派的没有难度，拦不了，用了攻坚档的提醒一句；同家日常档从名单里找
  #hardUnchecked(task) {
    if (task.difficulty || this.accounts.grade(task.client, task.model)?.grade !== 'hard') return null;
    const daily = this.#daily(task.client);
    return `所选 ${task.model} 是攻坚档，只用于复杂架构、疑难排障、逆向。${daily ? `同家日常档有 ${daily}，` : ''}可用 reassign 改派（排队中）或 stop 后重派`;
  }
  // 这家现在有的日常档型号；只写了旧配置键的用那里的说法
  #daily(client, options = this.options()) {
    const { modelTiers, challengeModels } = this.settings;
    if (!Object.keys(modelTiers ?? {}).length) return challengeModels?.[client]?.daily;
    return [...new Set(options.filter((o) => o.client === client).flatMap((o) => o.models).filter((m) => !m.avoid && m.grade?.listed && m.grade.grade === 'daily').map((m) => m.model))].join('、');
  }

  // notes：定型号时要提醒的话，空的跳过。advice：这次已经算过的看板结果，有看板时提醒由它给，不再按客户端分工提醒
  #dispatchReceipt(task, notes = [], advice = null) {
    const receipt = { ...this.view(task), outcomeTracking: true }, warnings = [];
    try { notes = [...notes, this.#hardUnchecked(task)]; } catch {} // 名单读不到时少一句提醒，派活仍然成功
    for (const note of notes) if (note) warnings.push(note + '。');
    // 这类活用户排过才由看板给提醒；没排过（scope 是 default）照原来的客户端分工提醒
    if (advice && advice.scope !== 'default') return warnings.length ? { ...receipt, warning: warnings.join(' ') } : receipt;
    try {
      const options = task.chosen_by === 'user' ? [] : this.options({ category: receipt.category });
      const [preferred] = recommendedClients(this.settings, receipt.category, options, advice ? advice.board : this.#board().board);
      if (task.chosen_by !== 'user' && preferred && preferred !== receipt.client) {
        const available = options.some((o) => o.client === preferred && eligibleForRecommendation(o));
        if (available) {
          const daily = this.#daily(preferred, options);
          warnings.push(`这类活默认给 ${preferred}，所选 ${receipt.client} 偏离默认分工；额度『先派』只在同类里挑号用。${daily ? `首选客户端日常档：${daily}。` : ''}`);
        }
      }
    } catch {
      // 名单或配置读不到时无法确认首选可用，派活仍然成功。
    }
    return warnings.length ? { ...receipt, warning: warnings.join(' ') } : receipt;
  }

  async dispatch(input) { return this.#dispatch(input); }

  // 只有调度器自己能建立父子关系。父任务持锁直到子任务和关联编号一起入库。
  async #dispatch(input, review = null) {
    let config;
    try { config = reviewConfig(input.cross_review); }
    catch (e) { throw new Rejected('CROSS_REVIEW', e.message); }
    const requestId = need(input.requestId, '请求编号');
    const spec = {
      parent: need(input.parent, '主窗会话编号'), parentName: input.parentName ?? null, name: need(input.name, '任务名'), category: need(input.category, '任务类别'),
      prompt: need(input.prompt, '任务正文'), cwd: path.resolve(need(input.cwd, '工作目录')), paths: (input.paths ?? []).map((p) => path.resolve(input.cwd, p)),
      client: input.client ?? null, model: input.model ?? null, effort: input.effort ?? null, account: input.account ?? null,
      chosenBy: input.chosenBy ?? null, reason: input.reason ?? null, userQuote: input.userQuote?.trim() || null, ...(input.allowSkip === true ? {allowSkip:true} : {}), companyConfirmed: input.companyConfirmed === true, retryOf: input.retryOf ?? null,
      ...(config && { cross_review: config }), ...(review && { review_of: review.task.id }),
      ...(input.relayTest === true && { relayTest: true }),
      devices: [...new Set((input.devices ?? []).map((d) => need(d, '模拟器名').toLowerCase()))], ...difficultyOf(input),
    };
    const hash = createHash('sha256').update(JSON.stringify(spec)).digest('hex');
    const replay = () => {
      const known = this.store.get('SELECT * FROM tasks WHERE request_id=?', requestId);
      if (!known) return null;
      if (known.request_hash !== hash) throw new Rejected('DUPLICATE', `请求编号 ${requestId} 已经用在另一个任务上：${known.name}`);
      return { ...this.#dispatchReceipt(known), duplicate: true };
    };
    const prior = replay(); if (prior) return prior;
    const own = this.store.get('SELECT task FROM sessions WHERE session_id=?', spec.parent)?.task;
    if (own && !this.store.takenOver(own)) throw new Rejected('NESTED', '后台任务里不能再派活，把要派的写进结果交主窗');
    if (!fs.statSync(spec.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Rejected('CWD', '工作目录不存在：' + spec.cwd);
    if (spec.retryOf && !this.store.task(spec.retryOf)) throw new Rejected('RETRY', '要重派的原任务不存在：' + spec.retryOf);
    // 为什么重派只是记账，不进请求指纹，不填照常派
    const why = spec.retryOf ? whyOf(input.why) : null;
    const unchecked = needDifficulty(spec, input.shell);
    const actor = { sessionId: spec.parent, client: input.parentClient ?? this.#clientOf(spec.parent) };
    // 排除这一条换人链里已经拒绝过的号：按看板往下找时不再找它们
    const advice = review?.advice ?? this.#advice({ category: spec.category, difficulty: spec.difficulty, parent: spec.parent, exclude: this.#refusedAccounts(spec.retryOf) });
    const context = { filterQuota: rows => this.#backgroundRows(rows, spec.parent), prefer: this.#prefer(advice), companyFallback: (account) => this.#refusedBefore(spec.retryOf, account), unloaded: this.#unloaded, named: await this.#named(spec, actor),
      boardNamed: advice.list.some((x) => x.account === spec.account && x.namedByBoard) };
    const skipAuthorization = await this.#consent(spec, actor, context);
    // Another identical request may have completed while native consent was being read.
    const concurrent = replay(); if (concurrent) return concurrent;
    const picked = this.accounts.select(spec, { ...context, skipAuthorization, paused: this.store.paused() });
    const boardNote = this.#boardVerdict(advice, spec, picked, { retryOf: spec.retryOf, parent: spec.parent, difficulty: spec.difficulty });
    if (!['user', 'main'].includes(spec.chosenBy)) throw new Rejected('MISSING', '写明是谁选的：user（用户点名）或 main（主窗指定）');
    if (spec.chosenBy === 'user' && !spec.userQuote) throw new Rejected('MISSING', '用户点名要附上用户原话');
    need(spec.reason, '选这个的理由');
    const id = randomUUID(), route = this.accounts.registry().accounts.find((a) => a.id === picked.account).route;
    this.reserveQuotaConsent(skipAuthorization, 'dispatch', requestId, hash);
    const reminder = spec.retryOf && !why && this.#needsWhy(spec.retryOf, true) ? remind(spec.retryOf) : null;
    this.store.tx(() => {
      this.store.insert('tasks', { id, request_id: requestId, request_hash: hash, parent: spec.parent, parent_name: spec.parentName, parent_client: input.parentClient ?? this.#clientOf(spec.parent), devices: JSON.stringify(spec.devices), name: spec.name, category: spec.category, prompt: spec.prompt, cwd: spec.cwd,
        paths: JSON.stringify(spec.paths), client: picked.client, account: picked.account, model: picked.model, effort: picked.effort, route,
        chosen_by: spec.chosenBy, reason: spec.reason, user_quote: spec.userQuote, pick_how: picked.how, retry_of: spec.retryOf, difficulty: spec.difficulty, agent_id: randomUUID(), created_at: this.now() });
      if (config) saveReview(this.store, id, { ...config, stage: 'implementing', round: 0, history: [] });
      if (review) {
        this.store.run('UPDATE tasks SET review_of=? WHERE id=?', review.task.id, id);
        saveReview(this.store, review.task.id, { ...review.state, review_task_id: id });
      }
      this.store.event(id, 'dispatched', { ...(spec.relayTest && { relayTest: true }),
        companyConfirmed: spec.companyConfirmed, companyFallback: picked.fallback, skipAuthorization: picked.skipAuthorization,
        ...(advice.hasBoard ? { board: { lane: advice.lane, scope: advice.scope, ...(picked.boardNamed ? { named: true } : {}) } } : {}) });
      if (spec.retryOf) this.store.event(spec.retryOf, 'rework', { via: 'retry', ref: id, why, detail: input.whyDetail?.trim() || null });
    });
    if (review) return; // 巡检末尾统一 pump，持父锁期间不等队列
    // 走专线的先查一眼线路，回执里就能看出是开跑了还是在等
    const line = this.#line(this.store.task(id));
    if (line && !line.down && !line.fresh(this.settings.lineCheckMs)) await line.peek();
    await this.pump();
    return { ...this.#dispatchReceipt(this.store.task(id), [picked.caution, picked.avoided, picked.misfit, picked.unused, unchecked, picked.boardNamed, boardNote, this.#laneNote(spec.category, advice.board)], advice), duplicate: false, ...(reminder ? { reminder } : {}) };
  }

  // 这一条换人链里的所有任务编号
  #retryChain(retryOf) {
    return this.store.all(`WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT t.retry_of FROM tasks t JOIN up ON t.id=up.id WHERE t.retry_of IS NOT NULL),
      chain(id) AS (SELECT id FROM up UNION SELECT t.id FROM tasks t JOIN chain ON t.retry_of=chain.id) SELECT id FROM chain`, retryOf).map((r) => r.id);
  }

  // 这一条换人链里已经拒绝过的账号，按看板往下找时跳过，不主动推荐它
  #refusedAccounts(retryOf) {
    if (!retryOf) return [];
    try {
      const chain = this.#retryChain(retryOf);
      if (!chain.length) return [];
      return this.store.all(`SELECT DISTINCT account FROM refusals WHERE void_reason IS NULL AND account IS NOT NULL AND task IN (${chain.map(() => '?').join(',')})`, ...chain).map((r) => r.account);
    } catch { return []; }
  }

  // 这一条换人链里派过的账号。拒绝过、没做成都算试过，换人时不再要求先给它们
  #triedAccounts(retryOf) {
    if (!retryOf) return new Set();
    return new Set(this.#retryChain(retryOf).filter((id) => this.store.lastRun(id)).map((id) => this.store.task(id).account));
  }

  // 这个号的这个型号在这条换人链里拒绝过没有。同一个号换型号重派（用户定过：先换同家更强的型号，
  // 都拒绝才换别家）不算「这个号拒绝过」。按型号比，不问是哪一家。读不出来就当拒绝过，不放宽。
  #refusedSameModel(retryOf, account, model) {
    if (!retryOf || !account || !model) return true;
    try {
      const chain = this.#retryChain(retryOf);
      if (!chain.length) return true;
      return !!this.store.get(`SELECT 1 FROM refusals WHERE void_reason IS NULL AND account=? AND model=? AND task IN (${chain.map(() => '?').join(',')})`, account, model, ...chain);
    } catch { return true; }
  }

  /**
   * 写明了 account 和 model、而且这个型号在这条链里没拒绝过时，不排除这个号再按看板判一次。
   * 别的条件（在不在图里、额度下限、接什么难度、停用）照常把关，只是不再拿「拒绝过」拦它。
   * 不符合条件就返回这一次的原因，由调用方照常退回。
   */
  #boardAfterModelSwap(spec, picked, retry) {
    if (!retry?.retryOf || !spec.account || !spec.model) return null;
    if (this.#refusedSameModel(retry.retryOf, picked.account, picked.model)) return null;
    const exclude = this.#refusedAccounts(retry.retryOf).filter((a) => a !== picked.account);
    const got = this.#advice({ category: spec.category, difficulty: retry.difficulty, parent: retry.parent, exclude });
    return { hit: got.list.find((x) => x.account === picked.account) ?? null, skip: got.skipped.find((x) => x.account === picked.account) ?? null };
  }

  // 写了不派的型号时，是不是用户点名要用、原话核过的。不是的由 select 退回
  async #named(spec, actor) {
    if (spec.chosenBy !== 'user' || !spec.userQuote || !avoided(spec.client, spec.model, this.settings.avoidModels)) return false;
    return verifyNamedModel(actor, { account: spec.account, model: spec.model, user_quote: spec.userQuote }, this.readQuotaUser);
  }

  // 用户当次放行：低额度的号、越过难度校验，都只核是不是他亲口说的
  #consent(spec, actor, context) {
    if (!spec.allowSkip && !spec.allowMisfit) return null;
    const { skip, misfit } = this.accounts.permitsNeeded(spec, { ...context, paused: this.store.paused() });
    for (const [on, name] of [[skip, 'allow_skip'], [misfit, 'allow_misfit']])
      if (on && spec.chosenBy !== 'user') throw new Rejected('QUOTA_AUTH', `${name} 须由用户指定，chosen_by 填 user`);
    return verifyQuotaConsent(actor, { allow_skip: skip, allow_misfit: misfit, account: spec.account, model: spec.model, effort: spec.effort, user_quote: spec.userQuote, retry_of: spec.retryOf }, this.readQuotaUser);
  }

  // 这次返工要不要提醒补原因：系统已知是外部原因的、拒绝的、压根没开跑的都不用
  #needsWhy(id, retry = false) {
    const last = this.store.get("SELECT end_reason r FROM runs WHERE task=? AND end_reason IS NOT 'line' ORDER BY n DESC LIMIT 1", id);
    if (!last || EXTERNAL.has(last.r) || last.r === 'refused') return false;
    if (this.store.get('SELECT 1 FROM outcomes WHERE task=? AND cause IS NOT NULL AND void_reason IS NULL', id)) return false; // 主窗已经记过原因
    return !(retry && this.store.get('SELECT 1 FROM refusals WHERE task=? AND void_reason IS NULL', id));
  }

  reserveQuotaConsent(permit, operation, requestId, hash) {
    if (!permit) return;
    const key = 'scheduler:' + createHash('sha256').update(JSON.stringify([operation,requestId,hash])).digest('hex');
    // The durable reservation is exclusive across Herdr and the scheduler. Leave it
    // in place if the DB transaction fails; the identical request may retry it.
    if (this.store.get("SELECT seq FROM events WHERE json_extract(data,'$.skipAuthorization.userTurn')=? AND json_extract(data,'$.skipAuthorization.sessionId')=? LIMIT 1", permit.userTurn, permit.sessionId) ||
        !claimQuotaConsent(permit,key,requestId,this.quotaConsentRoot))
      throw new Rejected('QUOTA_AUTH_USED', '该用户授权已用于另一个操作；查看原任务，不重复派发');
  }

  // 原任务确实拒绝过（整项或部分，没作废的），而这个账号在同一条换人链里还没拒绝过。没额度、出错等换人不算
  #refusedBefore(retryOf, account) {
    const refused = (id, who = null) => !!this.store.get('SELECT 1 FROM refusals WHERE task=? AND void_reason IS NULL AND (? IS NULL OR account=?)', id, who, who);
    if (!retryOf || !refused(retryOf)) return false;
    const chain = this.store.all(`WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT t.retry_of FROM tasks t JOIN up ON t.id=up.id WHERE t.retry_of IS NOT NULL),
      chain(id) AS (SELECT id FROM up UNION SELECT t.id FROM tasks t JOIN chain ON t.retry_of=chain.id) SELECT id FROM chain`, retryOf);
    return !chain.some(({ id }) => refused(id, account));
  }
  #clientOf(session) { try { return clientOfSession(session, this.accounts.registry()); } catch { return null; } }

  // 谁占着这些目录或模拟器：在跑的；排队的任务还要看排在自己前面的
  blocker(task, { queue = true } = {}) {
    const mine = pathsOf(task), devices = devicesOf(task);
    if (!mine.length && !devices.length) return null;
    const line = queue ? this.store.queued() : [], held = this.store.held();
    // 在等线路、等账号恢复、等着续接的没开跑，不替别的任务占着目录和模拟器
    const ahead = line.slice(0, Math.max(0, line.findIndex((t) => t.id === task.id))).filter((t) => !this.store.lineWaiting(t.id) && !this.store.continueWaiting(t.id) && !held.has(t.account));
    const running = this.store.openRuns().map((r) => this.store.task(r.task));
    return [...running, ...ahead].find((t) => t.id !== task.id && (pathsOf(t).some((p) => mine.some((m) => overlap(m, p))) || devicesOf(t).some((d) => devices.includes(d)))) ?? null;
  }

  // 可用物理内存是否低于门槛（MB）。设 0 或读不到一律放行。
  #readMemoryWait() {
    const limit = this.settings.minFreeMemoryMB ?? 0;
    if (!(limit > 0)) return null;
    let free = null;
    try { const v = this.freeMemoryMB(); if (Number.isFinite(v) && v >= 0) free = Math.floor(v); } catch {}
    if (free === null || free >= limit) return null;
    return { free, limit };
  }
  #refreshMemory() {
    const next = this.#readMemoryWait(), was = this.#lowMemory;
    this.#lowMemory = next;
    // 只在状态翻转时发一次事件，让中控台页面及时刷新，不刷屏
    if (!!next !== !!was && !this.#closing) {
      try { this.store.event(null, next ? 'memory-wait' : 'memory-ok', next ?? {}); } catch {}
    }
    return next;
  }

  pump() {
    return this.#pumping = this.#pumping.then(async () => {
      if (!this.#ready || this.#closing || !this.engine?.up) return;
      try { this.accounts.registry(); } catch {} // 总登记现在读不读得出来，下面要看
      if (this.store.queued().length && !this.accounts.registryProblem) {
        try { this.plan(); } catch {}
      }
      // 刚空出 0 任务且有待自动换代的账号变动时，先让底座换代再放新任务，防止新任务插队饿死换代
      if (this.#reloadSince && !this.store.openRuns().length && !this.store.get('SELECT 1 FROM runs WHERE retry_at IS NOT NULL')) {
        if (!this.#reloading && !this.#reloadTimer) {
          this.#reloadTimer = setTimeout(() => {
            this.#reloadTimer = null;
            if (this.#closing) return;
            this.#followRegistry().then((ok) => { if (ok) this.pump(); }).catch((e) => this.fault('跟随总登记出错', e));
          }, 0);
        }
        return;
      }
      const mem = this.#refreshMemory();
      const draining = this.#reloadDraining();
      for (const task of this.store.queued()) {
        if (!this.#ready || this.#closing || !this.engine?.up) break;
        const bad = this.#registryWait();
        if (bad) { if (this.store.continueWaiting(task.id)) this.#continueWait(task, bad); continue; }
        if (this.#blocked.has(task.account)) { if (this.store.continueWaiting(task.id)) this.#continueWait(task, this.#baseStale()); continue; }
        if (draining) continue; // 自动换底座排空中：暂缓放新任务，等手头在跑任务结束后立刻换代
        if (this.#merging(task.id)) continue;
        if (mem) continue; // 可用内存低于门槛：只拦新开跑，不停在跑的任务
        try {
          if (this.blocker(task) || !await this.#lock(task.id, () => this.#seat(task.id))) continue;
          if (this.#blocked.has(this.store.task(task.id).account)) continue; // 刚换过去的号可能也在等底座
          if (this.#lineOpen(task)) await this.#lock(task.id, () => this.#launch(task));
        } catch (e) { this.fault(`开跑出错 ${task.name}`, e); }
      }
    }).catch((e) => { if (!this.#closing) this.fault('排队出错', e); });
  }

  // 正要并进别的任务、那句话还没核清的：不能放出来开跑，否则同一份活可能做两遍
  #merging(id) { return this.store.get("SELECT * FROM messages WHERE merging=? AND state='pending'", id); }
  // 总登记这会儿读坏了，底座什么都不收：都等着，修好自动放行。登记读得出、只是内容变了的不在这里，照旧算底座待更新
  #registryWait() { return this.accounts.registryProblem ? '账号总登记修好（现在读坏了）' : null; }
  #baseStale() { return this.#bad ? `底座修好（自检没过：${this.#bad}）` : '底座更新（入口、线路或运行环境变了）'; }
  #lineSpec(task) { return lineOf(this.settings.lines, task.client, task.route); }
  // 任务走的专线现在的状态；不走专线的是 undefined
  #line(task) { return this.lines.get(this.#lineSpec(task)); }
  // 启动器是不是因为专线没就绪才拦的
  #lineBlocked(task, text) { const spec = this.#lineSpec(task); return !!spec && lineBlocked(spec, text); }
  // 没开过会话、还在排队（含等线路、等着续接）：能改派、能并进别的任务
  #pending(id) {
    const last = this.store.lastRun(id);
    return this.store.lineWaiting(id) || this.store.continueWaiting(id) ? !(last?.end_reason === 'line' && last.message_id) : !last && !this.store.lastEvent(id, 'cancelled');
  }
  // 走专线的任务这次能不能开。没查过就先去查，查完再排一遍，不让别的任务等
  #lineOpen(task) {
    task = this.store.task(task.id); // 排队名单是进循环时取的，中间可能已经改派、开跑或撤掉
    const line = this.#line(task);
    if (!line) return true;
    if (this.store.lineWaiting(task.id)) return line.stable && this.now() >= this.#lineRetryAt(task.id);
    if (line.down) { if (this.#pending(task.id)) this.store.event(task.id, 'line-wait', {}); return false; }
    if (line.fresh(this.settings.lineCheckMs)) return true;
    line.peek().then(() => this.pump());
    return false;
  }
  // 线路查着就绪、启动器却还是拦（比如转发进程对不上）时越试越慢，免得空转
  #lineRetryAt(id) {
    const r = this.store.get("SELECT COUNT(*) n, MAX(ended_at) at FROM runs WHERE task=? AND end_reason='line' AND n>(SELECT COALESCE(MAX(n),0) FROM runs WHERE task=? AND end_reason IS NOT 'line')", id, id);
    const waits = this.settings.lineRetryMs;
    return r.n ? r.at + waits[Math.min(r.n, waits.length) - 1] : 0;
  }
  // 开新会话用的正文：任务正文，加续接说明，加被线路挡下的那几轮里插进来、AI 没看到的话
  #promptOf(task) {
    const row = this.store.lastEvent(task.id, 'continued'), last = row ? JSON.parse(row.data) : null;
    const lost = this.store.all("SELECT m.text FROM messages m JOIN runs r ON r.id=m.run WHERE m.task=? AND m.state='ok' AND r.end_reason='line' AND r.message_id IS NULL AND r.n>? ORDER BY m.id", task.id, last?.n ?? 0);
    return task.prompt + (last?.tail ?? '') + (lost.length ? `\n\n主窗中途补充过：\n${lost.map((m) => '- ' + m.text.replace(/\n/g, '\n  ')).join('\n')}` : '');
  }
  async #lineTick() {
    if (this.#closing || !this.#ready) return;
    await Promise.all([...this.lines.values()].map((line) => this.#lineSample(line)));
  }
  async #lineSample(line) {
    const waiting = this.store.queued().filter((t) => this.#line(t) === line && this.store.lineWaiting(t.id));
    if (!waiting.length && !line.down) return;
    await line.sample();
    if (this.#closing) return;
    // 只有线路这会儿确实没好才提醒；只是在等目录的不算
    for (const task of waiting) if (this.store.lineWaiting(task.id) && ((line.down && !line.streak) || this.now() < this.#lineRetryAt(task.id))) this.#lineAlert(task);
    if (line.stable) this.pump();
  }
  // 等太久告诉主窗一次，任务接着等
  #lineAlert(task) {
    const { since, alerted } = this.store.lineSince(task.id);
    if (alerted || this.now() - since < this.settings.lineAlertMs) return;
    const { name, hint = '' } = this.#lineSpec(task);
    this.store.tx(() => {
      this.store.event(task.id, 'line-alert', {});
      this.#inbox(task, this.store.lastRun(task.id), 'line-wait', `等${name}恢复已 ${Math.max(1, Math.round((this.now() - since) / 60_000))} 分钟，任务没停，线路稳了自动开跑。${hint}`, false, null, false);
    });
    this.outbox.poke(task.parent);
  }
  // 启动器因线路没就绪拦下，这一轮什么都没干：不算崩溃，回去排队。
  // 开新会话的轮次换一个会话编号重开；续跑的轮次留着那句话，线路稳了再发
  #lineWait(task, run, detail) {
    this.#line(task).block();
    const ok = this.store.tx(() => {
      if (!this.store.endRun(run, 'line', { detail })) return false;
      if (!run.message_id) {
        this.store.run('UPDATE tasks SET agent_id=? WHERE id=?', randomUUID(), task.id);
        this.store.run('DELETE FROM sessions WHERE task=?', task.id);
      }
      this.store.event(task.id, 'line-wait', { n: run.n });
      return true;
    });
    if (!ok) return;
    this.#terminal.delete(task.id); this.#idle.delete(run.id); this.#empty.delete(run.id);
    if (run.seq && this.engine?.up) this.engine.call('ack', task.agent_id, run.seq).catch(e => this.log(e.message));
    this.pump();
  }
  // 续跑那一轮被线路挡下的，把同一句话再发一次
  async #relaunch(task, last) {
    const option = this.options().find((o) => o.account === task.account);
    if (option?.pending) return;
    try { await this.#resume(task, last.prompt, last.message_id.replace(/-line\d+$/, '') + '-line' + last.n, { retry: true }); }
    catch (e) {
      // 后台掉线、超时这类意外接着等，下次再试；明确不让续的才记失败
      if (!this.engine?.up || !(e instanceof Rejected)) return this.fault(`续跑出错 ${task.name}`, e);
      // 目录被占、底座待更新的下次再试；开了轮次的已经记过账
      if (['CONFLICT', 'NOT_SENT'].includes(e.code) || this.#blocked.has(task.account) || !this.store.lineWaiting(task.id)) return;
      const run = this.store.startRun(task.id, { generation: this.engine.generation });
      this.#finish(task, run, { reason: option?.quota.state === 'empty' ? 'quota' : 'failed', detail: '线路恢复后没续上：' + brief(e.message, 400) });
    }
  }

  // 只是账号被人暂停：接着排队，恢复了照常开跑。还有别的毛病（停用、没额度等）的不等，照常退回主窗
  #onHold(task) {
    if (!this.store.held().has(task.account)) return false;
    const { [task.account]: _, ...paused } = this.store.paused();
    const option = this.accounts.options({ paused }).find((o) => o.account === task.account);
    return !!(option?.available || option?.pending);
  }

  async #launch(task) {
    if (this.#closing || !this.#ready || !(this.store.lineWaiting(task.id) || this.#pending(task.id)) || this.#merging(task.id)) return;
    if (this.#refreshMemory()) return; // 等锁期间可用内存可能掉到门槛以下
    task = this.store.task(task.id); // 等锁的工夫里可能改派过
    const last = this.store.lastRun(task.id);
    if (last?.end_reason === 'continued') return this.#relay(task, last);
    if (this.#onHold(task)) return;
    if (last?.message_id) return this.#relaunch(task, last);
    const option = this.accounts.options({ paused: this.store.paused() }).find((o) => o.account === task.account);
    if (option?.pending) return; // 这家的清单还在读，读完会再来
    let reviewBlocked = false;
    if (task.review_of) {
      const parent = this.store.task(task.review_of), state = stateOf(parent);
      reviewBlocked = state?.stage !== 'reviewing' || state.stopping || state.review_task_id !== task.id ||
        !this.#reviewAdvice(parent, state, task.difficulty).list.some(x => x.account === task.account);
    }
    const prompt = this.#promptOf(task), run = this.store.startRun(task.id, { generation: this.engine.generation, prompt });
    if (option?.available && this.#low(task.account, option.quota, this.#below(task.parent)))
      return this.#finish(task, run, { reason: 'quota', detail: '排队期间账号额度已到后台交接线，请重新派活' });
    if (reviewBlocked) return this.#finish(task, run, { reason: 'failed', detail: '审阅账号已不符合看板或互审已停止' });
    // 排队期间账号可能用完或停用：退回主窗重选，不自动换
    if (!option?.available) return this.#finish(task, run, { reason: option?.quota.state === 'empty' ? 'quota' : 'failed', detail: `轮到它时账号已不可用：${option?.blocked ?? '登记里没有了'}` });
    try {
      await this.#create(task, run, prompt);
    } catch (e) {
      if (!this.engine?.up || e.code === "UNCERTAIN") return; // 后台整个没了，由 onDown 统一记
      if (DENIED.has(e.code)) return this.#unstart(task, run, e.message);
      await this.#killAll(task.id);
      if (this.#lineBlocked(task, e.message)) return this.#lineWait(task, run, brief(e.message, 600));
      this.#finish(task, run, { reason: 'crashed', detail: '没启动起来：' + brief(e.message, 400) });
    }
  }

  // 底座明确没收，这一轮等于没开：退回开之前的样子接着排队，不算崩溃。名单说能开、底座却一直拒的，拒够次数就交主窗
  #unstart(task, run, why) {
    try { this.plan(); } catch (e) { this.fault('核对底座版本出错', e); }
    const last = this.store.lastEvent(task.id, 'run-ended')?.seq ?? 0, before = this.store.waitBefore(task.id);
    // 总登记读坏时被拒的不算连拒
    const bad = this.#registryWait(), drops = this.store.get("SELECT COUNT(*) n FROM events WHERE task=? AND kind='run-dropped' AND seq>? AND json_extract(data,'$.registry') IS NULL", task.id, last).n;
    if (!bad && drops >= MAX_DROPS && (!run.message_id || before?.kind === 'line-wait')) { // 主窗自己发起的续跑不限次数
      this.#restore(task.id);
      return this.#finish(this.store.task(task.id), run, { reason: 'failed', detail: `底座连着 ${drops + 1} 次没收：${brief(why, 300)}` });
    }
    // 撤掉这一轮和「接着等」要一起落库：中间断了，任务就既不排队也没人知道
    const told = this.store.tx(() => {
      if (!this.store.dropRun(run, brief(why), bad ? { registry: true } : {})) return false;
      if (['line-wait', 'cancelled'].includes(before?.kind)) this.store.event(task.id, before.kind, JSON.parse(before.data ?? '{}'));
      return !run.message_id && this.store.lastRun(task.id)?.end_reason === 'continued'
        && this.#noteWait(task, bad ?? (this.#blocked.has(task.account) ? this.#baseStale() : `底座收下（${brief(why, 100)}）`));
    });
    this.#terminal.delete(task.id); this.#idle.delete(run.id); this.#empty.delete(run.id); this.#doubts.delete(run.id);
    if (told && this.#ready) this.outbox.poke(this.store.task(task.id).parent);
  }

  #home(task) {
    const data = this.accounts.registry(), account = data.accounts.find((a) => a.id === task.account);
    return { data, home: account ? registry.accountHome(account, { registry: data }) : null };
  }
  // 后台身份的说明。这个账号的开场钩子还在就由它说，不重复
  #identity(task) { return hooked(task.client, this.#home(task).home ?? '', 'session-opening') ? '' : startNotice(task.id); }

  // 给任务开一个新会话。续接文件每个会话一个新路径，开跑时不存在
  async #create(task, run, prompt) {
    const a = adapters[task.client], m = a.model?.(task.model, task.effort) ?? { model: task.model, thinking: task.effort };
    const handoff = path.join(this.settings.data, 'handoffs', task.id, run.n + '.md');
    fs.mkdirSync(path.dirname(handoff), { recursive: true }); fs.rmSync(handoff, { force: true });
    this.store.run('UPDATE tasks SET handoff=? WHERE id=?', handoff, task.id);
    await ensureDeviceServer(this.settings, this.log);
    this.store.run("UPDATE runs SET phase='sending',prompt=? WHERE id=?", prompt, run.id);
    await this.engine.create({ taskId: task.id, run: run.n, agentId: task.agent_id, account: task.account, cwd: task.cwd, model: m.model, thinking: m.thinking, mode: a.mode, prompt: prompt + this.#identity(task) + PROTOCOL + (a.promptNote ?? '') + cleanupNotice, title: task.name,
      env: { AGENT_TASK_ID: task.id, AGENT_TASK_HANDOFF: handoff, AGENT_TASK_PARENT: task.parent } });
    this.store.run("UPDATE runs SET phase='sent',prompt=NULL WHERE id=?", run.id);
    this.#collect(task.id);
    await this.#reconcile(task, run);
  }

  // ---- 上下文续接 ----
  // 这一轮里写的续接文件才算数，上一轮留下的不算。返回 null 没写，{ bad } 写了没写完，{ text } 可以续
  #handoff(task, run) {
    try {
      if (!task.handoff || fs.statSync(task.handoff).mtimeMs < run.started_at) return null;
      const lines = fs.readFileSync(task.handoff, 'utf8').replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
      const text = lines.slice(0, -1).join('\n').trim();
      return lines.at(-1).trim() === CONTINUE_MARK && text ? { text } : { bad: true };
    } catch { return null; }
  }
  // 同一任务换一个新会话接着做。旧进程核实全死才开新的；没开起来就退回旧会话，主窗还能续。
  async #continue(task, run, verdict, text, hand) {
    const runs = this.store.all("SELECT end_reason reason FROM runs WHERE task=? AND id!=? AND end_reason IS NOT 'line' ORDER BY n DESC", task.id, run.id), streak = runs.findIndex((r) => r.reason !== 'continued');
    const left = run.background ? await this.#clear(task.id) : await this.#killAll(task.id);
    const at = `续接文件在 ${task.handoff}`;
    if (left.length) return this.#finish(task, run, { ...verdict, reason: 'crashed', text, detail: `要续接，但旧进程没死干净（${left.map((p) => p.pid ?? p).join('、')}），没开新会话。${at}` });
    if ((streak < 0 ? runs.length : streak) >= MAX_CONTINUE) return this.#finish(task, run, { ...verdict, reason: 'unclear', text, detail: `已经连续续接 ${MAX_CONTINUE} 次还没做完，停下等主窗决定。${at}` });
    try { this.plan(); } catch (e) { this.fault('核对底座版本出错', e); }
    const option = this.options().find((o) => o.account === task.account);
    let to = null, hold = null;
    const early = option?.available && this.#early(task, option.quota);
    if (early || (!option?.available && !option?.pending)) {
      const empty = early || option?.quota.state === 'empty', spare = empty ? await this.#spare(task) : null;
      if (spare?.relay) return this.#switch(task, run, verdict, text, spare);
      if (spare?.account) to = spare;
      // 底座待更新、账号被暂停或停用：不是任务的错，留着续接资格等
      else if (option && !empty) hold = this.#waitFor(task, option);
      else return this.#finish(task, run, { ...verdict, reason: empty ? 'quota' : 'failed', text, detail: `要续接时账号不可用：${option?.blocked ?? '登记里没有了'}${spare ? `。没换号：${spare.why}` : ''}。${at}` });
    }
    hold ??= this.#registryWait();
    await this.#sweep(task.id, true); // 没核清的插话先定下来，才知道要不要带给新会话
    const why = to ? `上下文快满，而且账号 ${task.account} 的额度用完，换到同一家的 ${to.account} 开了新会话` : '上下文快满换了新会话';
    return this.#renew(task, run, { verdict, text, to, hold, hand: hand.text, detail: task.handoff,
      tail: `\n\n---\n（调度说明）这个任务前面已经做了一部分，因为${why}。先${to ? '核对现场，再' : ''}读下面的续接说明，从没做完的地方接着做，别重做。${this.#said(task)}\n\n续接说明：\n${hand.text}` });
  }
  #waitFor(task, option) { return this.#blocked.has(task.account) ? this.#baseStale() : `账号 ${task.account} 恢复（${brief(option.blocked, 100)}）`; }
  // 续接暂时开不了新会话：任务回到排队，条件好了自动续。同一个原因只记一次，主窗只告诉一次
  #continueWait(task, why) {
    if (this.store.tx(() => this.#noteWait(task, why)) && this.#ready) this.outbox.poke(this.store.task(task.id).parent);
  }
  // 要在事务里调。返回 true 是这次告诉了主窗
  #noteWait(task, why) {
    const n = this.store.lastRun(task.id).n, old = this.store.continueWaiting(task.id);
    if (old?.n === n && old.why === why) return false;
    const told = !!this.store.get("SELECT 1 FROM events WHERE task=? AND kind='continue-wait' AND json_extract(data,'$.n')=?", task.id, n);
    this.store.event(task.id, 'continue-wait', { n, why });
    const quota = JSON.parse(this.store.lastEvent(task.id, 'continued')?.data ?? '{}').quotaWait;
    if (!told) this.#inbox(task, this.store.lastRun(task.id), 'continue-wait', quota ? `账号 ${task.account} ${quota.early ? '额度已到后台交接线' : '额度用完'}，${why}。有额度后自动接着做，急的话可以改派。` : `上下文快满，续接文件已经写好，但现在开不了新会话，在等${why}。好了会自动接着做，不用管；急的话用 reassign 换个能用的账号，不要了就 stop`, false, null, false);
    return !told;
  }
  // 等着续接的任务轮到了：条件好了就开新会话，没好接着等
  async #relay(task, last) {
    const latest = this.store.lastEvent(task.id, 'continued', 'reassigned');
    const previous = latest?.kind === 'continued' && JSON.parse(latest.data);
    const wait = previous?.quotaWait, now = this.now();
    const option = this.options().find(o => o.account === task.account);
    const fresh = reliable(option?.quota, now) && option.quota.observedAt >= (wait?.reset ?? latest?.at ?? 0);
    // 临近重置时优先等原号。全员耗尽时每遍都重选，旧号的采集断了也不拖住别家。
    if (wait?.preferOwn && (now < wait.reset || !fresh)) return;
    if (!wait && option?.pending) return;
    const early = option?.available && this.#early(task, option.quota);
    if (early || !option?.available || (wait && !fresh)) {
      const empty = early || option?.quota.state === 'empty', row = latest;
      const spare = (empty || wait) && previous ? await this.#spare(task, { waiting: wait }) : null;
      if (spare?.waitAt) {
        if (JSON.stringify(wait) !== JSON.stringify(spare.waitAt))
          this.store.run('UPDATE events SET data=? WHERE seq=?', JSON.stringify({ ...previous, quotaWait: spare.waitAt }), row.seq);
        return this.#continueWait(task, spare.why);
      }
      if (wait && !spare?.account) return;
      if (!spare?.account) {
        if (option && !empty) return this.#continueWait(task, this.#waitFor(task, option));
        this.#restore(task.id);
        const run = this.store.startRun(task.id, { generation: this.engine.generation });
        return this.#finish(this.store.task(task.id), run, { reason: empty ? 'quota' : 'failed', detail: `等着续接时账号不可用：${option?.blocked ?? '登记里没有了'}${spare ? `。没换号：${spare.why}` : ''}。续接文件在 ${last.detail}` });
      }
      this.store.tx(() => {
        this.store.run('UPDATE events SET data=? WHERE seq=?', JSON.stringify({ ...previous, quotaWait: undefined,
          from: task.account, to: spare.account, resetAt: wait?.reset ?? spare.resetAt }), row.seq);
        if (wait) this.#inbox(task, last, 'quota-relay', `「${task.name}」额度恢复，交给 ${spare.account} 继续，编号不变。`, false, null, false);
        this.#changeAccount(task, spare);
      });
      task = this.store.task(task.id);
      if (wait && this.#ready) this.outbox.poke(task.parent);
      if (!this.#lineOpen(task)) return;
    }
    const prompt = this.#promptOf(task);
    return this.#open(task, this.store.startRun(task.id, { generation: this.engine.generation, prompt }), prompt);
  }
  // 等着续接的任务不等了：最后一轮的结果从「续接」落成「被停」，不然只看轮次的人会以为它还在跑
  #endWait(id, detail) {
    const last = this.store.lastRun(id);
    if (last?.end_reason === 'continued') this.store.run("UPDATE runs SET end_reason='stopped',detail=? WHERE id=?", `${detail}。续接文件在 ${last.detail}`, last.id);
    this.#restore(id);
  }
  // 续接的新会话没开起来：退回旧会话，主窗还能续。中途改派过的退不回去
  #restore(id) {
    const row = this.store.lastEvent(id, 'continued', 'reassigned');
    if (row?.kind !== 'continued' || this.store.session(id)) return;
    const old = JSON.parse(row.data);
    this.store.run('UPDATE tasks SET agent_id=?,handoff=?,account=?,route=COALESCE(?,route) WHERE id=?', old.agent, old.file, old.account, old.route ?? null, id);
    if (old.client) this.store.run('UPDATE tasks SET client=?,model=?,effort=? WHERE id=?', old.client, old.model, old.effort, id);
    if (old.session) this.store.run('INSERT INTO sessions(task,session_id,at) VALUES(?,?,?)', id, old.session, this.now());
    // 只写进了续接说明、新会话却没开成的话：旧会话收没收到还是不知道，告诉主窗
    for (const m of (old.folded ?? []).map((x) => this.store.get('SELECT * FROM messages WHERE id=?', x))) {
      const task = this.store.task(id);
      this.store.run("UPDATE messages SET state='lost',detail='不知道送没送到' WHERE id=?", m.id);
      this.#inbox(task, this.store.lastRun(id), 'delivery', m.merging ? `「${this.store.task(m.merging).name}」是并进「${task.name}」的，但不知道这份活送没送到，新会话也没开成。先看「${task.name}」的结果里有没有这份活，没有就重新派`
        : `不知道「${task.name}」的插话「${brief(m.text, 40)}」送没送到，换的新会话也没开成。先看任务的回复里有没有照这句做，没做就 resume 时带上`, false, null, false);
    }
  }
  #said(task) {
    const list = (state) => this.store.all('SELECT text FROM messages WHERE task=? AND state=? ORDER BY id', task.id, state).map((m) => '- ' + m.text.replace(/\n/g, '\n  ')).join('\n');
    const said = list('ok'), dim = list('pending');
    return (said ? `\n\n主窗中途补充过：\n${said}` : '') + (dim ? `\n\n主窗还说过下面的话，不确定前一个会话收没收到。先核对现场，没照做就补上：\n${dim}` : '');
  }
  // 额度用完时找同一家的另一个号：现在允许自动用、有额度、有同一个型号和档位、这个任务没用过。返回 { account, route }，没有就是 { why }，没开这个功能是 null
  async #sameFamily(task, used, strict) {
    if (task.chosen_by === 'user' && /指定$/.test(task.pick_how ?? '')) return { why: `账号 ${task.account} 是用户点名的` };
    const held = heldClients(this.accounts.registry().accounts, this.settings.data).get(task.client);
    if (held) return { why: `同一家有多个自动账号，还没同意自动换号。看说明并同意：${agreeCommand(task.client)}` };
    const peers = () => this.options().filter((o) => o.client === task.client && o.permission === 'auto' && !used.has(o.account));
    if (peers().some((o) => o.pending)) await this.accounts.ready();
    const list = peers();
    if (!list.length) return { why: '同一家没有别的可以自动用的账号' };
    // 额度没读到的、要用户确认的都不算能换。读数只是旧了的照样能换：用完的本来就不能派，低额度的 select 会跳过
    const unread = (o) => strict ? !reliable(o.quota, this.now()) : o.quota.state === 'unknown' && !o.quota.stale;
    const paused = { ...this.store.paused(), ...Object.fromEntries([...used].map((id) => [id, '这个任务已经用过'])) };
    for (const o of list) if (!paused[o.account] && (o.needsCompanyConfirm || unread(o))) paused[o.account] = o.needsCompanyConfirm ? '要用户确认' : '额度读不到';
    try {
      const { account } = this.accounts.select({ client: task.client, model: task.model, effort: task.effort ?? 'none', category: task.category }, { paused, unloaded: this.#unloaded, filterQuota: rows => this.#backgroundRows(rows, task.parent) });
      return { account, route: this.accounts.registry().accounts.find((a) => a.id === account).route };
    } catch (e) { if (e instanceof Rejected) return { why: brief(e.message) }; throw e; }
  }
  relaySnapshot({ parent }) {
    need(parent, '主窗会话编号');
    return { tasks: this.list({ parent, limit: -1 }), unread: this.inbox({ parent }), options: this.options() };
  }
  #relayBoard(task, now) {
    const { board } = this.#board();
    const context = { board, parent: this.#parentChain(task.parent), now };
    return { ...relaySettings({ ...context, background: true }), pick: (options, exclude) => candidates({ ...context, options, exclude, running: this.#runningIn(task.category, board, task.id),
      category: task.category, difficulty: task.difficulty || 'normal', settings: this.settings }) };
  }
  #priorAttempts(task) {
    const used = new Set([task.account]);
    const resets = new Map();
    for (const { data } of this.store.all("SELECT data FROM events WHERE task=? AND kind='continued' ORDER BY seq", task.id)) {
      const { account, from, to, resetAt, quotaWait } = JSON.parse(data);
      if (account) used.add(account);
      if (to) { used.add(from).add(to); resets.set(from, resetAt); resets.delete(to); }
      for (const [id, at] of Object.entries(quotaWait?.resets ?? {})) if (used.has(id)) resets.set(id, at);
    }
    for (const [id, at] of resets) {
      if (id === task.account || !at || at > this.now()) continue;
      const q = this.accounts.quota(id);
      if (reliable(q, this.now()) && q.state === 'ok' && q.observedAt >= at) used.delete(id);
    }
    const refused = new Set(this.store.all(`WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT t.retry_of FROM tasks t JOIN up ON t.id=up.id WHERE t.retry_of IS NOT NULL),
      chain(id) AS (SELECT id FROM up UNION SELECT t.id FROM tasks t JOIN chain ON t.retry_of=chain.id)
      SELECT DISTINCT client FROM refusals WHERE task IN (SELECT id FROM chain) AND void_reason IS NULL`, task.id).map(r => r.client));
    return { used, refused };
  }
  async #spare(task, { simulate = false, waiting = false } = {}) {
    if (!switchOn(this.settings, 'auto-switch')) return null;
    const { used, refused } = this.#priorAttempts(task);
    const now = this.now(), board = this.#relayBoard(task, now);
    if (!board.on) return this.#sameFamily(task, used, false);
    const named = task.chosen_by === 'user';
    if (named && /指定$/.test(task.pick_how ?? '')) return { why: '用户点名了账号，保留原任务交主窗处理' };
    const quota = this.accounts.quota(task.account);
    if (!waiting && !simulate && !reliable(quota, now)) return { why: '没有新鲜可信的额度读数，未接力' };
    const low = this.#low(task.account, quota, board.startBelow);
    const early = !simulate && !!low;
    const resetAt = simulate ? null : low?.at ?? threshold(quota, now)?.at ?? waiting?.reset ?? null;
    if (!waiting && soon(resetAt, now, board)) return { relay: true, early, waitAt: { preferOwn: true, reset: resetAt, early },
      why: `${task.account} 即将在 ${localTime(resetAt)} 重置` };
    const same = !refused.has(task.client) && await this.#sameFamily(task, used, true);
    if (same?.account) return { ...same, relay: true, resetAt, early };
    const options = this.#backgroundRows(this.options({ category: task.category }), task.parent);
    const exclude = options.filter(o => used.has(o.account) || refused.has(o.client) || o.client === task.client ||
      !reliable(o.quota, now) || o.quota.state !== 'ok').map(o => o.account);
    const { list, skipped, scope } = board.pick(options, exclude);
    const next = !named && list.find(t => !exclude.includes(t.account) && adapters[t.client]);
    if (next) {
      const route = this.accounts.registry().accounts.find(a => a.id === next.account)?.route;
      return { ...next, effort: next.effort === 'none' ? null : next.effort, route: route ?? null, relay: true, resetAt, early };
    }
    const onLane = new Set(skipped.map(o => o.account));
    const first = firstReset(options, now, o => {
      if ((!o.low && o.blocked !== o.quota.reason) || o.needsCompanyConfirm || refused.has(o.client)) return false;
      if (o.client === task.client) return o.permission === 'auto';
      return !named && onLane.has(o.account) && (o.permission === 'auto' || (scope === 'window' && o.permission === 'named'));
    }, o => o.low ?? threshold(o.quota, now));
    const full = named ? [] : skipped.filter(o => o.full).map(o => o.account);
    if (!waiting && !early && !first && !full.length && quota.state !== 'empty') return { why: named ? '用户指定的客户端和型号不能换家' : '同家和看板上都没有可接力的账号' };
    const resets = { ...waiting?.resets };
    for (const o of options) {
      const at = (o.low ?? threshold(o.quota, now))?.at;
      if (at && used.has(o.account)) resets[o.account] = at;
    }
    const earliest = first ?? (resetAt > now ? { account: task.account, at: resetAt } : null);
    return { relay: true, early, waitAt: { reset: resetAt, resets, early }, why: full.length ? `${full.join('、')} 都满了，在等空出来` : earliest
      ? `${earliest.account} 最早在 ${localTime(earliest.at)} 恢复` : '还读不到最早恢复时间，正在轮询可用账号' };
  }

  // 命令行的预览和模拟都使用真正的选号。模拟标记只认初派事件里的，不能给已有任务补。
  async quotaRelay({ task: id, simulate = false }) {
    const t = this.#task(id);
    return this.#lock(t.id, async () => {
      const task = this.store.task(t.id);
      if (simulate && JSON.parse(this.store.lastEvent(task.id, 'dispatched')?.data ?? '{}').relayTest !== true)
        throw new Rejected('RELAY', '只能模拟派活时带测试标记的任务');
      const run = this.store.openRun(task.id);
      const active = run && !run.stopping && run.phase === 'sent' && !this.store.stuck(run) && !this.store.pendingPermissions(task.id).length;
      const progress = run ? await this.#lastText(task).catch(() => '') : this.store.lastRun(task.id)?.result;
      const body = redact(task.prompt + this.#said(task) + '\n\n' + this.#relayBody(task, progress));
      const target = await this.#spare(task, { simulate });
      const signal = this.#terminal.get(task.id);
      const interrupted = signal && judge({ ...signal, client: task.client, text: progress ?? '' }).reason === 'quota';
      const trigger = !!run && !!threshold(this.accounts.quota(task.account), this.now());
      const why = !active ? '任务没在运行、正在停或等待审批' : !target ? '自动换号已关' : target.why ??
        (simulate ? '模拟额度用完' : interrupted ? '本轮因额度用完中断' : target.early ? '额度已到后台交接线，等本轮写完续接' : trigger ? '额度读数已用完，仍需本轮报额度中断才换' : '还没有额度中断信号');
      if (!simulate) return { task: task.id, why, target, body, willRelay: !!(active && interrupted && target?.account) };
      if (!active || !target?.account) throw new Rejected('RELAY', why);
      this.#up();
      const snap = await this.engine.snapshot(task.agent_id);
      if (!snap || snap.pendingPermissions?.length || this.#terminal.has(task.id) || this.store.openRun(task.id)?.id !== run.id)
        throw new Rejected('RELAY', '任务状态变了，未模拟');
      const left = await this.#clear(task.id);
      if (left.length) {
        await this.#closeOut(task, run, { reason: 'quota', detail: '模拟额度用完，旧进程没退干净，没换号' });
        throw new Rejected('ALIVE', '旧进程没退干净，没开新会话');
      }
      await this.#switch(task, run, { reason: 'quota', detail: why }, progress, target);
      return this.view(task);
    });
  }

  #relayBody(task, text) {
    const session = this.store.session(task.id);
    let file;
    if (session) try {
      const { home } = this.#home(task);
      const logs = agentOf(task.client).window?.logs?.([home], session, {}) ?? registry.sessionFiles(task.client, home, session);
      if (logs.length === 1) file = logs[0];
    } catch { /* 仍带上调度收到的进展和现场 */ }
    return relayNote({ background: true, cwd: task.cwd, history: relayHistory(task.client, session, file), progress: text });
  }
  #changeAccount(task, to) {
    this.store.run('UPDATE tasks SET client=?,account=?,route=?,model=?,effort=? WHERE id=?',
      to.client ?? task.client, to.account, to.route, to.model ?? task.model, to.model ? to.effort ?? null : task.effort, task.id);
  }
  // 额度用完、旧进程已经清干净：任务编号不变，在另一个号上开新会话接着做
  async #switch(task, run, verdict, text, to) {
    await this.#sweep(task.id, true);
    let hand = null;
    try { hand = fs.readFileSync(task.handoff, 'utf8').replace(/^\uFEFF/, '').replace(CONTINUE_MARK, '').trim(); } catch { /* 这个会话没写过 */ }
    const row = this.store.lastEvent(task.id, 'continued');
    hand ||= row ? JSON.parse(row.data).hand : null;
    if (to.relay) {
      const waiting = to.waitAt;
      const cause = to.early ? '额度已到后台交接线' : '额度用完';
      const why = waiting ? '在等' + to.why : '换到 ' + to.account;
      const tail = redact(`\n\n---\n（调度说明）账号 ${task.account} ${cause}，${why}。先核对现场，接着原任务做。${this.#said(task)}\n\n${this.#relayBody(task, text)}${hand ? '\n\n前一份续接说明：\n' + hand : ''}`);
      return this.#renew(task, run, { verdict, text, to: waiting ? null : to, hand: redact(hand), hold: waiting ? to.why : null,
        quotaWait: waiting, detail: `${cause}，${why}`, tail });
    }
    return this.#renew(task, run, { verdict, text, to, hand, detail: `额度用完，换号：${task.account} → ${to.account}。${verdict.detail ?? ''}`,
      tail: `\n\n---\n（调度说明）这个任务前面可能已经做了一部分，因为账号 ${task.account} 的额度用完，换到同一家的 ${to.account} 开了新会话，看不到之前的对话。先核对现场：工作目录里已有的改动、提交和产物，做到哪一步了，再从没做完的地方接着做，别重做。${this.#said(task)}${hand ? `\n\n前一个会话留下的续接说明（之后可能又做了一些，以现场为准）：\n${hand}` : ''}` });
  }
  // 结束这一轮，给同一个任务另开一个会话；to 有值就同时换到那个账号，hold 有值就先排着等。旧进程要先核实死光。没开起来就退回旧会话。
  async #renew(task, run, { verdict, text, to, hold = null, hand, detail, tail, quotaWait = null }) {
    const old = { agent: task.agent_id, session: this.store.session(task.id) }, agent = randomUUID(), prompt = task.prompt + tail;
    const dim = this.store.all("SELECT * FROM messages WHERE task=? AND state='pending'", task.id); // 没核清的话已经写进 tail，算交到了
    const next = this.store.tx(() => {
      if (!this.store.endRun(run, 'continued', { result: text || null, detail })) return null;
      if (verdict.refusal) this.#refused(task, verdict.refusal);
      if (verdict.refusal) this.#inbox(task, run, 'partial-refusal', `有一部分拒绝，其余还在接着做：${brief(verdict.refusal.reason, 300)}`, false, null, false);
      this.store.run('UPDATE tasks SET agent_id=? WHERE id=?', agent, task.id);
      if (to) this.#changeAccount(task, to);
      if (to?.relay) this.#inbox(task, run, 'quota-relay', `「${task.name}」因 ${task.account} ${to.early ? '额度已到后台交接线' : '额度用完'}，交给 ${to.account} 接着做，编号不变。`, false, null, false);
      this.store.run('DELETE FROM sessions WHERE task=?', task.id);
      this.store.event(task.id, 'continued', { n: run.n, agent: old.agent, session: old.session, file: task.handoff, tail, hand, account: task.account, route: task.route,
        client: task.client, model: task.model, effort: task.effort, ...(quotaWait && { quotaWait }), ...(to?.resetAt && { resetAt: to.resetAt }), ...(dim.length ? { folded: dim.map((m) => m.id) } : {}), ...(to ? { from: task.account, to: to.account } : {}) });
      for (const m of dim) this.store.run("UPDATE messages SET state='ok',detail='没核清，已写进续接说明' WHERE id=?", m.id);
      if (hold) { this.#noteWait(task, hold); return 'held'; }
      return this.store.startRun(task.id, { generation: this.engine.generation, prompt });
    });
    if (!next) return;
    for (const m of dim) if (m.merging) this.#merged(m);
    this.#resetBackground(run);
    this.#terminal.delete(task.id); this.#idle.delete(run.id); this.#empty.delete(run.id); this.store.touch(task.id);
    if ((verdict.refusal || hold || to?.relay) && this.#ready) this.outbox.poke(task.parent);
    const fresh = this.store.task(task.id);
    if (hold) {
      if (run.seq && this.engine?.up) this.engine.call('ack', old.agent, run.seq).catch(e => this.log(e.message));
      this.pump(); // 目录和设备放开了
      return;
    }
    return this.#open(fresh, next, prompt);
  }
  async #open(task, run, prompt) {
    try { await this.#create(task, run, prompt); }
    catch (e) {
      if (!this.engine?.up || e.code === "UNCERTAIN") return; // 由 onDown 统一记
      if (DENIED.has(e.code)) return this.#unstart(task, run, e.message);
      await this.#killAll(task.id);
      if (this.#lineBlocked(task, e.message)) return this.#lineWait(task, run, brief(e.message, 600));
      const { from, to, file } = JSON.parse(this.store.lastEvent(task.id, 'continued').data);
      this.store.tx(() => this.#restore(task.id));
      this.#finish(this.store.task(task.id), run, { reason: 'crashed', detail: `${to ? `换号 ${from} → ${to} 后` : '续接的'}新会话没启动起来：${brief(e.message, 300)}。续接文件在 ${file}` });
    }
  }

  // ---- 快满提醒 ----
  // 在跑的这一轮到线了就让它写续接文件，同一会话同一档只说一次。没送到留给下次巡检，不影响任务
  #usage(task, snap) {
    const { data, home } = this.#home(task), sessionId = this.store.session(task.id), ctx = { client: task.client, home, sessionId, data, registry };
    const record = recordUsage(ctx), engine = snap?.lastUsage?.contextWindowUsedTokens;
    // 会话记录和各家钩子是同一个口径，读不到才用底座报的
    const now = record ?? (engine > 0 ? { used: engine, window: snap.lastUsage.contextWindowMaxTokens } : null);
    const band = bandOf({ client: task.client, model: task.model, effort: task.effort, window: now?.window }, data.clients.find((c) => c.id === task.client)?.capabilities, reminderSettings(this.log, this.env));
    const row = this.store.lastEvent(task.id, 'context-line'), set = row ? JSON.parse(row.data) : null;
    return { ctx, now, record: record?.used ?? null, engine: engine ?? null, band, line: set?.agent === task.agent_id ? { ...band, first: Math.min(set.first, band.first) } : band };
  }
  #reminded(task) {
    const row = this.store.lastEvent(task.id, 'context-reminded', 'context-reset'), last = row?.kind === 'context-reminded' ? JSON.parse(row.data) : null;
    return last?.agent === task.agent_id ? last : null;
  }
  async #remind({ id }, { id: runId }, snap) {
    const task = this.store.task(id), run = this.store.openRun(id);
    if (run?.id !== runId || run.agent !== task.agent_id || run.stopping || this.#terminal.has(id) || !switchOn(this.settings, 'auto-continue', undefined, task.client)) return;
    // 只在步骤之间插话。只能打断当前轮的客户端等自然续接，再由 #continue 核对额度。
    const last = this.#reminded(task);
    if (adapters[task.client].tiers.step === 'step' && !this.#blocked.has(task.account)) {
      const notice = this.store.lastEvent(id, 'quota-reminded');
      const reminded = notice && JSON.parse(notice.data).n === run.n;
      if (!reminded && !last && this.#early(task, this.accounts.quota(task.account)) && !this.#handoff(task, run) &&
          !this.store.pendingPermissions(id).length && !this.#subagents(task, run)?.running.length) {
        const key = `quota-${id}-${run.n}`;
        this.store.event(id, 'quota-reminded', { n: run.n });
        try { await this.engine.send(task.agent_id, redlineNotice(null, task.handoff, CONTINUE_MARK), 'steer', key, task.account); }
        catch (e) { this.fault('额度交接提醒未确认', e); }
        return;
      }
    }
    const { ctx, now, record, engine, band, line } = this.#usage(task, snap);
    if (!now) return;
    const bucket = bucketOf(now.used, line);
    if (bucket < 0) { if (last) this.store.event(id, 'context-reset', { n: run.n, used: now.used }); this.#over.delete(id); this.#unreminded.delete(id); return; } // 压缩过，下次越线重新提醒
    // Kimi、agy 插不进当前轮，提醒要打断它，一个会话只打断一次
    const interrupts = adapters[task.client].tiers.step !== 'step';
    if (last) {
      const sameBand = last.first === line.first && last.step === line.step;
      if (interrupts || (sameBand ? bucket <= last.bucket : now.used < last.used + line.step)) return;
    }
    if (this.#handoff(task, run)) return void this.#unreminded.delete(id); // 已经在写续接了
    const note = { n: run.n, agent: task.agent_id, first: line.first, step: line.step, bucket, used: now.used, record, engine };
    if (hooked(task.client, ctx.home, 'context-watch') && bucketOf(now.used, band) >= 0) {
      if (hookBucket(ctx, band) >= bucketOf(now.used, band)) { this.#unreminded.delete(id); return void this.store.event(id, 'context-reminded', { ...note, by: 'hook' }); }
      const key = `${task.agent_id}:${bucket}`, seen = this.#over.get(id);
      if (seen?.key !== key) this.#over.set(id, { key, at: this.now() });
      if (this.now() - this.#over.get(id).at < this.settings.contextHookGraceMs) return; // 先让钩子说
      claimHook(ctx, band, now);
    }
    if (interrupts && this.#subagents(task, run)?.running.length) return; // 打断会把子代理一起停掉
    const tries = this.store.get("SELECT COUNT(*) n FROM events WHERE task=? AND kind='context-remind-failed' AND json_extract(data,'$.agent')=? AND json_extract(data,'$.first')=? AND json_extract(data,'$.bucket')=?", id, task.agent_id, line.first, bucket).n;
    if (tries >= MAX_REMIND_TRIES || this.#blocked.has(task.account)) return; // 底座待更新时发不进去，不白费次数
    const key = `context-${id}-${run.n}-${line.first}-${bucket}-${tries}`;
    try { await this.engine.send(task.agent_id, redlineNotice(now.used, task.handoff, CONTINUE_MARK), interrupts ? 'interrupt' : 'steer', key, task.account); }
    catch (e) {
      if (!this.engine?.up) return; // 断线了：接回来后用同一个编号再发，底座收过就不会重复
      const tail = await this.engine.timeline(task.agent_id, { direction: 'tail', limit: 50, projection: 'projected' }).catch(() => null);
      if (!tail?.entries.some((x) => x.item.clientMessageId === key)) {
        this.store.event(id, 'context-remind-failed', { ...note, why: brief(e.message) });
        return this.#remindFailed(task, e);
      }
    }
    this.#unreminded.delete(id);
    this.store.event(id, 'context-reminded', { ...note, by: 'scheduler' });
  }
  // 在跑的任务现在用了多少上下文：会话记录和底座报的各是多少，线在哪，提醒过没有
  async context() {
    this.#up();
    return Promise.all(this.store.openRuns().map(async (run) => {
      const task = this.store.task(run.task), { record, engine, band, line } = this.#usage(task, await this.engine.snapshot(task.agent_id).catch(() => null)), last = this.#reminded(task);
      return { task: task.id, name: task.name, client: task.client, account: task.account, model: task.model, record, engine, first: line.first, step: line.step, custom: line !== band, reminded: last && { by: last.by, used: last.used } };
    }));
  }
  // 验证用：只给这个任务现在的会话单设第一次提醒的线，换了会话就失效
  contextLine({ task: id, first }) {
    const task = this.#task(id);
    if (!Number.isSafeInteger(first) || first < 1000) throw new Rejected('MISSING', '提醒线写整数，至少 1000');
    if (!this.store.openRun(task.id)) throw new Rejected('ENDED', '任务没在跑');
    first = Math.min(first, reminderSettings(this.log, this.env).first);
    this.store.event(task.id, 'context-line', { agent: task.agent_id, first });
    return { task: task.id, first };
  }

  // ---- 执行层事件 ----
  #onStream(agent, e) {
    const task = this.store.get('SELECT * FROM tasks WHERE agent_id=?', agent);
    if (!task || this.#closing) return;
    const run = this.store.openRun(task.id);
    if (!run) return this.#lateTurn(task, e);
    if (run.generation !== this.engine.generation || (e.seq && e.seq <= run.seq)) return;
    // 命令退出通知可能比下一轮早到。撤掉旧提醒，保留还在等交回的事实，直到新一轮开始。
    if (e.type !== 'thread_started') this.#resetBackground(run, !e.type.startsWith('turn_'));
    if (e.type === 'gap') this.store.run("UPDATE runs SET phase='unknown' WHERE id=?", run.id);
    if (e.type === 'turn_started') {
      this.#terminal.delete(task.id);
      this.store.run('UPDATE runs SET turn=?,terminal=NULL WHERE id=?', e.turnId ?? null, run.id);
      this.#sure(run);
      if (this.store.lastEvent(task.id, 'subagents-wait', 'subagents-resumed')?.kind === 'subagents-wait') this.store.event(task.id, 'subagents-resumed', { n: run.n });
    }
    if (e.type !== 'timeline' || this.now() - (this.#touched.get(task.id) ?? 0) > 5000) { this.#touched.set(task.id, this.now()); this.store.touch(task.id); }
    if (e.type === 'thread_started' && e.sessionId) this.#session(task, e.sessionId);
    if (e.type === 'permission_requested') this.#onPermission(task, e.request);
    if (e.type === 'permission_resolved') this.#resolved(task, e.requestId);
    const end = { turn_completed: 'completed', turn_failed: 'failed', turn_canceled: 'canceled' }[e.type];
    if (end && (!e.turnId || !run.turn || e.turnId === run.turn)) {
      this.#terminal.set(task.id, { event: end, recorded: e.recorded, turn: e.turnId, error: [e.error, e.diagnostic, e.reason].filter((x) => typeof x === 'string').join('\n') });
      this.store.run('UPDATE runs SET terminal=? WHERE id=?', JSON.stringify(this.#terminal.get(task.id)), run.id);
      if (this.#ready) this.#lock(task.id, () => this.#settle(task)).catch((x) => this.log(`收尾出错 ${task.name}：${x.message}`));
    }
    if (e.seq) this.store.run('UPDATE runs SET seq=? WHERE id=?', e.seq, run.id);
  }
  #resolved(task, id) {
    this.store.tx(() => {
      this.store.run('UPDATE permissions SET resolved_at=COALESCE(resolved_at,?) WHERE id=? AND task=?', this.now(), id, task.id);
      this.store.run("UPDATE inbox SET read_at=COALESCE(read_at,?) WHERE task=? AND permission_id=?", this.now(), task.id, id);
    });
  }
  #session(task, id) {
    this.store.run('UPDATE runs SET session=? WHERE task=? AND ended_at IS NULL', id, task.id);
    if (this.store.session(task.id) === id) return;
    this.store.run('INSERT INTO sessions(task,session_id,at) VALUES(?,?,?) ON CONFLICT(task) DO UPDATE SET session_id=excluded.session_id,at=excluded.at', task.id, id, this.now());
    this.store.event(task.id, 'session', { id });
    this.#stale(task.id, 'line-wait', 'continue-wait');
    this.#collect(task.id);
  }
  #onPermission(task, req) {
    if (adapters[task.client].approveTools && req.kind === 'tool') {
      // 这两家没有后台免审批档，和现在开窗派活一样放行普通工具；提问和计划仍转主窗
      this.engine.permit(task.agent_id, req.id, { behavior: 'allow' }).catch((e) => this.log('放行工具失败：' + e.message));
      return;
    }
    const run = this.store.openRun(task.id);
    if (!run) return;
    this.store.tx(() => {
      const added = this.store.run('INSERT OR IGNORE INTO permissions(id,task,run,kind,title,detail,at,agent) VALUES(?,?,?,?,?,?,?,?)',
        req.id, task.id, run.id, req.kind ?? null, req.title ?? req.name ?? null,
        JSON.stringify({ name: req.name, description: req.description, input: req.input, actions: req.actions }), this.now(), task.agent_id);
      if (added.changes) this.#inbox(task, run, 'permission', '等授权：' + brief(req.title ?? req.name) + ' ' + brief(req.description ?? JSON.stringify(req.input ?? ''), 160), false, req.id);
    });
  }

  // 这一轮核不准了：记下从哪一刻起、为什么。真看到它在动才算核清（#sure），到期由 #giveUp 收尾
  #doubt(run, why, phase = true) {
    this.#doubted.add(run.id);
    this.store.run(`UPDATE runs SET unverified_at=COALESCE(unverified_at,?),doubt=?${phase ? ",phase=CASE WHEN phase IN ('prepared','sending') THEN phase ELSE 'unknown' END" : ''} WHERE id=? AND ended_at IS NULL`, this.now(), why, run.id);
  }
  #sure(run) {
    this.#doubts.delete(run.id);
    this.store.run('UPDATE runs SET unverified_at=NULL,doubt=NULL WHERE id=? AND unverified_at IS NOT NULL', run.id);
  }
  // 核了这么久还没结论。任务还有动静就不停它，从最后一次动静重新算；一点动静都没有才收尾
  async #giveUp(task, runId) {
    const run = this.store.openRun(task.id), limit = this.settings.verifyTimeoutMs;
    if (run?.id !== runId || !run.unverified_at || !this.engine?.up) return;
    const last = run.stopping ? 0 : await this.#lastOutput(task, run);
    if (last > run.unverified_at && this.now() - last < limit) {
      if (this.store.get("SELECT 1 FROM events WHERE task=? AND kind='verify-extended' AND json_extract(data,'$.run')=?", task.id, run.id)) return;
      this.store.tx(() => {
        this.store.event(task.id, 'verify-extended', { run: run.id, why: run.doubt });
        this.#inbox(task, run, 'unverified', `「${task.name}」这一轮核不准（${run.doubt}），但任务还在动，所以没停它。可以接着等，也可以插话问一句，不要了就 stop；完全没动静满 ${Math.max(1, Math.round(limit / 60_000))} 分钟才会收尾`, false, null, false);
      });
      return this.outbox.poke(task.parent);
    }
    const minutes = Math.max(1, Math.round((this.now() - Math.max(run.unverified_at, last)) / 60_000));
    return this.#closeOut(task, run, { reason: 'unclear', detail: `核对了 ${minutes} 分钟还没结论，这段时间也没有任何动静（${run.doubt}），先收尾。`
      + (this.store.session(task.id) ? '会话还在：先看做到哪了，没做完就 resume 接着做' : '没建起会话，续不了，要做就重新派，retry_of 填这个任务') });
  }
  // 任务最后一次有产出是什么时候：收到的事件、会话记录里最新一条、子代理的动静，取最晚的
  async #lastOutput(task, run) {
    const at = this.#activity(task.id);
    if (this.now() - at < this.settings.verifyTimeoutMs / 2) return at;
    const page = await this.engine.timeline(run.agent ?? task.agent_id, { direction: 'tail', limit: 1, projection: 'projected' }).catch(() => null);
    let subs = []; try { subs = this.#subagents(task, run)?.running ?? []; } catch { /* 查不到就不算 */ }
    const last = Math.max(at, Date.parse(page?.entries.at(-1)?.timestamp) || 0, ...subs.map((a) => a.at));
    if (last > at) this.#seen(task.id, last);
    return last;
  }
  // 收尾先清进程，清干净了才放开目录和设备。清不掉就占着不放（和「旧进程还没死干净，不续跑」一个道理），巡检接着清。
  // 返回 true 是收完了。self 是派活的主窗自己叫停的，当场收完不用再告诉它
  async #closeOut(task, run, { reason, detail, self = false, text }) {
    text ??= run.result ?? await this.#lastText(task).catch(() => '');
    const left = await this.#clear(task.id), before = this.store.stuck(run);
    if (!this.engine?.up) return false;
    this.#cleanAt.set(run.id, this.now());
    if (!left.length) {
      const now = this.store.openRun(task.id);
      const freed = before ? `之前清不掉的进程已经清干净，占着的目录和设备放开了。${detail ?? ''}` : reason === 'stopped' ? detail : `${detail}。占着的目录和设备已放开`;
      this.#finish(task, run, { reason: now?.stopping ? 'stopped' : reason, text, detail: freed, self: self && !before });
      return true;
    }
    if (before) return false;
    const pids = left.map((p) => /^\d+/.exec(p)?.[0]).filter(Boolean).join('、');
    this.store.tx(() => {
      if (reason === 'done') this.store.run('UPDATE runs SET result=? WHERE id=?', text, run.id);
      this.store.event(task.id, 'cleanup-stuck', { run: run.id, reason, detail, left });
      this.#inbox(task, run, 'cleanup-stuck', `「${task.name}」要收尾，但有进程清不掉：${left.join('、')}。免得两边同时改，它占着的目录和设备先不放开，排队的任务接着等。`
        + `调度会一直接着清，清干净了自动放开并告诉你。一直清不掉的话，手动结束${pids ? `进程 ${pids}` : '这个任务的进程'}，或者重启电脑，之后会自动放开`, false, null, false);
    });
    if (this.#ready) this.outbox.poke(task.parent);
    return false;
  }
  // 清进程，等它们真退了再说。返回还活着的，查不出来也算没清干净
  async #clear(id) {
    try {
      const killed = await this.#killAll(id), rows = new Map();
      for (const p of [...this.store.all('SELECT pid,started_at startedAt,image FROM processes WHERE task=?', id), ...killed]) if (p.startedAt) rows.set(p.pid + ':' + p.startedAt, p);
      const nameless = killed.filter((p) => !p.startedAt), list = [...rows.values()];
      let alive = [];
      for (let i = 0; i < 15; i++) {
        const state = list.length ? await this.engine.host.alive(list) : [];
        alive = list.filter((_, k) => state[k]);
        if (!alive.length) break;
        await sleep(200);
      }
      return [...alive, ...nameless].map((p) => `${p.pid}${p.image ? `（${path.basename(p.image)}）` : ''}`);
    } catch (e) { this.log('收尾时清进程失败：' + e.message); return [`没查出来（${brief(e.message, 80)}）`]; }
  }

  // 推送可能漏：任务秒完时信号早于订阅，断线期间的也不补发。主动看一眼，有的客户端也只在这里才给会话编号。
  async #reconcile(task, run, sure = false) {
    const snap = await this.engine.snapshot(task.agent_id).catch(() => null);
    if (this.store.openRun(task.id)?.id !== run.id) return;
    if (snap?.persistence?.sessionId) this.#session(task, snap.persistence.sessionId);
    if (!snap) return this.#doubt(run, '底座里查不到这个会话');
    for (const p of snap.pendingPermissions ?? []) this.#onPermission(task, p);
    const background = backgroundCount(snap);
    if (snap.activeTurn || snap.pendingPermissions?.length || snap.nextTurnPending || (background && !adapters[task.client].commands)) {
      this.store.run("UPDATE runs SET phase='sent',turn=COALESCE(?,turn) WHERE id=?", snap.activeTurn?.turnId ?? null, run.id);
      this.#sure(run);
      return snap.activeTurn && !snap.pendingPermissions?.length ? snap : null; // 正干着，巡检接着看上下文
    }
    const idle = snap && !snap.activeTurn && !snap.nextTurnPending && ['idle', 'error', 'closed'].includes(snap.status);
    // 刚派下去可能还没转成「在跑」，连着两次都闲着才算数；已经有回复的当场就能定
    const n = idle ? (this.#idle.get(run.id) ?? 0) + 1 : 0;
    this.#idle.set(run.id, n);
    if (this.store.openRun(task.id)?.id !== run.id) return; // 查的工夫里已经收尾或换了会话
    if (!idle || this.#terminal.has(task.id)) return;
    if (background && snap.status !== 'idle') return;
    if (snap.status === 'idle' && !(await this.#lastText(task))) {
      if (sure || n >= 2) this.#doubt(run, '会话闲着，却没收到结束消息，也没有回复');
      return;
    }
    // 续跑的话还没回执：会话停在「出错」可能是清旧进程时留下的，不是这一轮死了。真出错会有结束消息
    if (snap.status !== 'idle' && this.store.get("SELECT 1 FROM messages WHERE run=? AND state='pending' AND effective='turn'", run.id)) return this.#doubt(run, '续跑的话没收到回执，会话也没有动');
    if (this.#terminal.has(task.id) || this.store.openRun(task.id)?.id !== run.id) return;
    this.#terminal.set(task.id, { event: snap.status === 'idle' ? 'completed' : 'failed', error: snap.lastError ?? '' });
    this.#lock(task.id, () => this.#settle(task)).catch((x) => this.log(`收尾出错 ${task.name}：${x.message}`));
  }

  // 结束信号到了之后看现场再定。被新一轮顶替的、还有后台活在跑的，都不算结束。
  async #settle({ id }) {
    const task = this.store.task(id);
    const run = this.store.openRun(task.id), last = this.#terminal.get(task.id);
    if (!run || !last || !this.engine?.up || run.phase === 'unknown' || run.generation !== this.engine.generation || this.store.stuck(run)) return;
    // 停下再续的话还没核清：可能马上就有新一轮，先不收尾，由 #verify 定
    if (last.event !== 'failed' && !run.stopping && this.store.get("SELECT 1 FROM messages WHERE run=? AND state='pending' AND effective='restart'", run.id)) return;
    let snap = await this.engine.snapshot(task.agent_id);
    for (let i = 0; i < 20 && snap?.status === 'running' && !snap.activeTurn; i++) { await sleep(50); snap = await this.engine.snapshot(task.agent_id); }
    if (snap?.persistence?.sessionId) this.#session(task, snap.persistence.sessionId);
    if (!snap) return this.#doubt(run, '底座里查不到这个会话');
    const background = backgroundCount(snap);
    if (snap.activeTurn || snap.nextTurnPending || snap.pendingPermissions?.length || (snap.status === 'running' && !background)) return this.#resetBackground(run, true);
    if (last.event === 'completed' && (background || run.background) && (this.store.pendingPermissions(id).length ||
        this.store.get("SELECT 1 FROM messages WHERE run=? AND state='pending'", run.id))) return this.#resetBackground(run, true);
    const count = async () => (await this.engine.host.taskProcesses(task.id)).length;
    let alive = (await count()) > 0;
    if (last.event === 'failed') for (let i = 0; i < 15 && alive; i++) { await sleep(100); alive = (await count()) > 0; }
    if (last.event === 'completed' && background > 0 && alive)
      return this.#background(task, run, last, snap);
    if (snap.status === 'running') return;
    // 命令刚退出，客户端可能还在传交回通知。明确说在等结果的，必须等下一轮。
    if (last.event === 'completed' && run.background && alive) {
      const state = JSON.parse(run.background);
      if (!state.exited) {
        state.exited = this.now();
        this.store.run('UPDATE runs SET background=? WHERE id=?', JSON.stringify(state), run.id);
        this.#stale(id, 'background');
        return;
      }
      if (state.waiting || this.now() - state.exited < CONTINUE_GRACE) return;
    }
    const { text, tools } = await historySince(options => this.engine.timeline(task.agent_id, options), run, adapters[task.client].historyByTurn ? last.turn : undefined);
    // 立即插话的取消事件和下一轮完成事件可能在查现场时先后到达。
    // 新事件已排队收尾，旧事件不能拿下一轮的回复提前结束任务。
    if (this.#terminal.get(task.id) !== last) return;
    if (run.background && alive) {
      const fresh = await this.engine.snapshot(task.agent_id);
      if (!fresh || fresh.status !== 'idle' || fresh.activeTurn || fresh.nextTurnPending || fresh.pendingPermissions?.length ||
          fresh.waitingOn || backgroundCount(fresh) || this.#terminal.get(id) !== last) return;
      const info = this.#readCommands(task, run);
      if (info?.text?.trim() !== text || this.store.pendingPermissions(id).length) return;
    }
    // 启动器没放行，AI 一个字没回过（时间线里只有后台补的那条系统报错）
    if (last.event === 'failed' && (!text || text.startsWith('[System Error]')) && !run.stopping && this.#lineBlocked(task, last.error)) {
      await this.#killAll(task.id);
      return this.#lineWait(task, run, brief(last.error, 600));
    }
    const verdict = judge({ ...last, client: task.client, text, processAlive: alive, permissionOpen: this.store.pendingPermissions(task.id).length > 0,
      tools, permissionDenied: !!this.store.get("SELECT 1 FROM permissions WHERE run=? AND decision='deny'", run.id) });
    if (this.#awaitSubagents(task, run, last, verdict, alive)) return; // 巡检会再来看
    if (last.event === 'completed' && ['done', 'unclear'].includes(verdict.reason)) {
      const hand = this.#handoff(task, run);
      if (hand?.text && (!run.background || text.endsWith(CONTINUE_MARK))) return this.#continue(task, run, verdict, text, hand);
      if (hand) Object.assign(verdict, { reason: 'unclear', detail: `写了续接文件但没写完整，没有自动续接，看 ${task.handoff}` });
    }
    if (!task.review_of && verdict.reason === 'quota' && !run.stopping && !this.store.pendingPermissions(task.id).length) {
      const spare = await this.#spare(task);
      const left = spare?.relay ? await this.#clear(task.id) : await this.#killAll(task.id);
      if (left.length && spare?.relay) return this.#closeOut(task, run, { reason: 'quota', detail: '额度用完，旧进程没退干净，没有接力' });
      if ((spare?.account || spare?.waitAt) && !left.length) return this.#switch(task, run, verdict, text, spare);
      if (left.length) verdict.detail += `（还有 ${left.length} 个进程没清掉${spare ? '，没换号' : ''}）`;
      else if (spare) verdict.detail += `（没换号：${spare.why}）`;
    } else if (verdict.reason !== 'done') { const left = await this.#killAll(task.id); if (left.length) verdict.detail = `${verdict.detail ?? ''}（还有 ${left.length} 个进程没清掉）`; }
    // 续跑时客户端一启动就退出、一个字没回（12-18：被停后原会话里残留的后台通知抢了这一轮，客户端补一句就退出）：自动再续一次，只试一次
    const resumed = run.message_id && !run.retry && !reviewWaiting(stateOf(task));
    if (resumed && !verdict.noRetry && last.recorded && ['unclear', 'crashed', 'failed'].includes(verdict.reason) && last.recorded - run.started_at < 60_000) {
      this.#finish(task, run, { ...verdict, text, detail: '续跑秒退，安排自动再续一次', retryAt: last.recorded + (this.settings.resumeRetryMs ?? 3000) });
      this.#schedule(this.store.lastRun(task.id));
      return;
    }
    this.#finish(task, run, { ...verdict, text });
  }
  // ---- 这一轮答完了，后台命令还在跑 ----
  #resetBackground(run, keep = false) {
    if (!run?.background) return;
    const state = JSON.parse(run.background);
    if (keep && state.stale) return;
    this.store.tx(() => {
      const next = keep ? JSON.stringify({ stale: true, waiting: state.waiting, exited: state.exited }) : null;
      this.store.run('UPDATE runs SET background=? WHERE id=?', next, run.id);
      this.#stale(run.task, 'background');
    });
    this.#commands.delete(run.id);
  }
  #readCommands(task, run) {
    const read = adapters[task.client].commands, session = this.store.session(task.id);
    if (!read || !session || !/^[a-z0-9_-]+$/i.test(session)) return null;
    const { home } = this.#home(task);
    if (!home) return null;
    const files = registry.sessionFiles(task.client, home, session);
    if (files.length !== 1) return null;
    const file = files[0], stat = fs.statSync(file);
    const key = [file, stat.size, stat.mtimeMs].join(':');
    const cached = this.#commands.get(run.id);
    if (cached?.key === key) return cached;
    const data = read(file, session);
    const after = fs.statSync(file);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return null;
    const result = { ...data, key };
    this.#commands.set(run.id, result);
    return result;
  }
  // 收尾前再看一次现场。连着两次快照之间来了新一轮、插话或授权，都要重新等。
  async #background(task, run, last, snap, notice) {
    const count = backgroundCount(snap), id = task.id;
    const blocked = current => !current || !['idle', 'running'].includes(current.status) || current.activeTurn || current.nextTurnPending ||
      current.pendingPermissions?.length || current.waitingOn > count || backgroundCount(current) !== count ||
      current.persistence?.sessionId !== this.store.session(id) || this.store.pendingPermissions(id).length ||
      this.store.get("SELECT 1 FROM messages WHERE run=? AND state='pending'", run.id);
    const reset = () => {
      const current = this.store.openRun(id);
      if (current?.id === run.id) this.#resetBackground(current, true);
    };
    if (!count || blocked(snap) || run.stopping || !adapters[task.client].commands) return reset();
    const { text, tools } = await historySince(options => this.engine.timeline(task.agent_id, options), run, adapters[task.client].historyByTurn ? last.turn : undefined);
    const alive = !notice || (await this.engine.host.taskProcesses(id)).length;
    const fresh = await this.engine.snapshot(task.agent_id);
    const current = this.store.openRun(id);
    if (!alive || current?.id !== run.id || current.stopping || current.phase !== 'sent' || this.#terminal.get(id) !== last || !this.engine?.up || blocked(fresh)) return reset();
    let info, subs;
    try { info = this.#readCommands(task, run); subs = this.#subagents(task, run); }
    catch { return reset(); }
    if (!text || !tools || info?.text?.trim() !== text || info.running.length !== count || !subs || subs.running.length ||
        info.running.some(c => !Number.isFinite(c.started) || !c.command?.trim())) return reset();
    const hand = this.#handoff(task, run);
    const verdict = judge({ ...last, client: task.client, text, tools });
    const continuing = hand?.text && text.endsWith(CONTINUE_MARK) && ['done', 'unclear'].includes(verdict.reason);
    // 等待表述只用来挡收尾。普通报告始终由主窗看过原文后决定。
    const waiting = /(?:等(?:待|着|到)?[^。！？\n]{0,30}(?:跑完|结果|结束|完成|返回|交回|通知|测试|命令|进程|子代理|回执)|待(?:回执|结果|通知|测试|命令|进程)|(?:还没|尚未|仍未|还未)(?:跑完|结束|返回|交回)|(?:跑完|结束|返回|完成)后?再|(?:仍在|还在)(?:跑|运行|执行|等)|when .* finishes|waiting for)/iu.test(text);
    const key = createHash('sha256').update(JSON.stringify([info.running, text, last, hand, this.#activity(id), info.replyId])).digest('hex');
    let state = current.background && JSON.parse(current.background);
    if (state?.key !== key) {
      reset();
      state = { key, since: this.now(), count, waiting, collectable: verdict.reason === 'done' && !waiting && !hand && !text.endsWith(CONTINUE_MARK) };
      this.store.run('UPDATE runs SET background=? WHERE id=?', JSON.stringify(state), run.id);
    }
    const elapsed = this.now() - state.since;
    const commands = info.running.map(c => {
      const seconds = Math.max(0, Math.floor((this.now() - c.started) / 1000));
      return `${c.id} ${c.command}（已跑 ${Math.floor(seconds / 60)} 分钟 ${seconds % 60} 秒）`;
    }).join('\n');
    if (continuing && !waiting && elapsed >= CONTINUE_GRACE && !notice)
      return this.#continue(task, run, verdict, text, { text: `${hand.text}\n\n换会话时已停止以下后台命令，按需重启：\n${commands}` });
    if ((continuing && !waiting) || elapsed < BACKGROUND_NOTICE) return;
    if (notice) {
      if (state.notice !== notice || !state.collectable) return;
      return this.#closeOut(task, run, { reason: 'done', detail: '主窗收下最后一条回复', text, self: true });
    }
    if (state.notice) return;
    this.store.tx(() => {
      const action = state.collectable ? '就按这份结果收，用 result，填 task 和这条消息的编号 notice。' : '请核对任务进度。';
      state.notice = this.#inbox(task, run, 'background', `话说完了，还挂着后台命令。\n${commands}\n\n最后一段回复：\n${text}\n\n${action}`, false, null, false);
      this.store.run('UPDATE runs SET background=? WHERE id=?', JSON.stringify(state), run.id);
    });
    this.outbox.poke(task.parent);
  }
  async collectResult({ task: id, notice, by }) {
    const task = this.#task(id);
    return this.#lock(task.id, async () => {
      this.#up();
      const current = this.store.task(task.id);
      this.#own(current, by);
      const run = this.store.openRun(task.id), last = this.#terminal.get(task.id);
      const stale = () => new Rejected('STALE', '这份结果现在不能收，请重新查看任务状态和收件箱');
      if (!Number.isSafeInteger(notice) || !run?.background || JSON.parse(run.background).notice !== notice ||
          last?.event !== 'completed' || this.store.stuck(run) || run.generation !== this.engine.generation) throw stale();
      const snap = await this.engine.snapshot(current.agent_id);
      const done = snap && await this.#background(current, run, last, snap, notice);
      if (done) return this.view(current);
      if (this.store.stuck(run)) throw new Rejected('ALIVE', '进程还没清干净，调度会接着清');
      throw stale();
    });
  }

  // ---- 原生子代理 ----
  #subagents(task, run) {
    return subagentsOf({ client: task.client, settings: this.settings, agentId: task.agent_id, sessionId: this.store.session(task.id),
      home: this.#home(task).home, since: run.started_at, now: this.now() });
  }
  // 这一轮正常结束了，但它开的子代理还没交回：不算做完。返回 true 是先不收尾，false 是按（可能改过的）结论往下走。
  #awaitSubagents(task, run, last, verdict, alive) {
    if (last.event !== 'completed' || !['done', 'unclear'].includes(verdict.reason) || run.stopping) return false;
    const row = this.store.lastEvent(task.id, 'subagents-wait', 'subagents-resumed');
    let wait = row?.kind === 'subagents-wait' ? JSON.parse(row.data) : null;
    // 换了一个结束信号，说明 AI 已经接着干过了
    if (wait && (wait.n !== run.n || (wait.turn && last.turn && wait.turn !== last.turn) || (wait.recorded && last.recorded && wait.recorded !== last.recorded))) wait = null;
    const give = (reason, detail) => { Object.assign(verdict, { reason, detail, noRetry: true }); return false; };
    if (!alive) return wait ? give('crashed', '在等子代理时 AI 进程退出了，子代理跟着没了') : false;
    let found = null;
    try { found = this.#subagents(task, run); } catch (e) { this.fault('查子代理出错', e); }
    const running = found?.running ?? null;
    if (!running && !wait) return false; // 判断不了的照旧
    const now = this.now(), since = wait?.since ?? now;
    const hold = (data) => { this.store.event(task.id, 'subagents-wait', { n: run.n, since, turn: last.turn ?? null, recorded: last.recorded ?? null, ...data }); return true; };
    if (!running || running.length) {
      const active = Math.max(since, ...(running ?? []).map((a) => a.at));
      if (now - active >= this.settings.subagentStallMs) return give('unclear', `子代理 ${Math.round((now - active) / 60_000)} 分钟没动静也没交回，按卡死停下了；要接着做就续接`);
      this.#seen(task.id, active); // 子代理在动，任务就不算没动静
      const count = running?.length ?? wait.count;
      return wait?.count === count || hold({ count });
    }
    if (!wait) return false; // 结束时没有在跑的
    if (wait.count) return hold({ count: 0, doneAt: now });
    // 有的客户端自己接着干时不开新一轮，只能看记录还有没有在写；总时长仍然封顶
    const busy = Math.max(wait.doneAt, found?.parentAt ?? 0, this.#activity(task.id));
    if (now - busy < this.settings.subagentGraceMs && now - wait.doneAt < this.settings.subagentStallMs) return true;
    return verdict.reason === 'done' ? give('unclear', '子代理已经交回，但之后没见 AI 开新一轮：最后这条回复可能还是等子代理时说的中间话。没汇总就续接') : false;
  }
  #activity(id) { return this.store.get('SELECT at FROM activity WHERE task=?', id)?.at ?? 0; }
  #seen(id, at) { this.store.run('INSERT INTO activity(task,at) VALUES(?,?) ON CONFLICT(task) DO UPDATE SET at=MAX(at,excluded.at)', id, at); }
  // 主 AI 等前台子代理时自己没有事件：子代理最近还在动，就记进活动时间。读不到、查出错都当没有
  #subagentActive(task, run) {
    this.#peeked.set(run.id, this.now());
    try {
      const at = Math.max(0, ...(this.#subagents(task, run)?.running ?? []).map((a) => a.at));
      if (this.now() - at >= this.settings.quietMinutes * 60_000) return false;
      this.#seen(task.id, at);
      return true;
    } catch (e) { this.fault('查子代理出错', e); return false; }
  }
  // 已经记成做完之后它又自己开了一轮（多半是子代理晚交回）：先别收进程，回复接到结果后面并告诉主窗
  #lateTurn(task, e) {
    if (!this.#ready) return;
    const run = this.store.lastRun(task.id);
    if (run?.end_reason !== 'done' || this.store.takenOver(task.id)) return;
    if (e.type === 'turn_started' && e.recorded > run.ended_at) this.#late.set(task.id, run.id);
    if (this.#late.get(task.id) === run.id && (e.type !== 'timeline' || this.now() - (this.#touched.get(task.id) ?? 0) > 5000)) { this.#touched.set(task.id, this.now()); this.store.touch(task.id); }
    if (!['turn_completed', 'turn_failed', 'turn_canceled'].includes(e.type) || this.#late.get(task.id) !== run.id) return;
    this.#late.delete(task.id);
    this.#lock(task.id, async () => {
      if (this.#closing || this.store.lastRun(task.id).id !== run.id) return;
      const text = await replySince((options) => this.engine.timeline(task.agent_id, options), run);
      const old = this.store.get('SELECT result FROM runs WHERE id=?', run.id).result ?? '';
      if (text && !old.includes(text)) {
        this.store.tx(() => {
          this.store.run('UPDATE runs SET result=? WHERE id=?', `${old}\n\n---\n（记成做完之后它又接着回了一段）\n${text}`, run.id);
          this.#inbox(task, run, 'late-reply', `做完之后又交回了新内容：${brief(text, 300)}`, false, null, false);
        });
        this.outbox.poke(this.store.task(task.id).parent);
      }
      this.#releaseLater(task.id);
    }).catch((x) => this.fault('收晚到的结果出错', x));
  }
  #schedule(run) {
    if (!run.retry_at || this.#closing) return;
    clearTimeout(this.#retryTimers.get(run.id));
    const timer = setTimeout(() => {
      this.#retryTimers.delete(run.id);
      this.#lock(run.task, async () => {
        const current = this.store.lastRun(run.task);
        if (this.#closing || !this.#ready || current?.id !== run.id || !current.retry_at) return;
        if (this.store.takenOver(run.task) || this.store.openRun(run.task)) {
          this.store.run('UPDATE runs SET retry_at=NULL WHERE id=?', run.id);
          return;
        }
        try { await this.#resume(this.store.task(run.task), run.prompt, run.message_id + '-retry', { retry: true }); }
        catch (e) {
          this.store.run('UPDATE runs SET retry_at=NULL WHERE id=?', run.id);
          this.log('自动再续失败：' + e.message);
          // 开了新一轮的，那一轮自己记账；没开成的在这里交代，不能停在「安排自动再续」
          if (this.store.lastRun(run.task).id === run.id) this.#amend(this.store.task(run.task), run, `续跑秒退，本来安排自动再续，没续成：${brief(e.message, 300)}。会话还在，条件好了用 resume 接着做`);
        }
      }).catch(e => this.fault('自动再续失败', e));
    }, Math.max(0, run.retry_at - this.now()));
    this.#retryTimers.set(run.id, timer);
  }
  // 只取最后一轮的回复，没有就是空，不拿上一轮的充数
  async #lastText(task) {
    return replySince(options => this.engine.timeline(task.agent_id, options), this.store.openRun(task.id));
  }

  // 事情已经过去的提醒算看过了，不再拿它叫人
  #stale(id, ...kinds) { for (const k of kinds) this.store.run('UPDATE inbox SET read_at=? WHERE task=? AND kind=? AND read_at IS NULL', this.now(), id, k); }
  #refused(task, r) {
    this.store.insert('refusals', { task: task.id, at: this.now(), client: task.client, model: task.model, account: task.account, category: task.category, scope: r.scope, part: r.scope === 'partial' ? r.reason : null, reason: r.reason, route: task.route, source: r.source });
  }
  // 已经记过账的一轮，后来发现说法要改：改说明，再告诉主窗一次
  #amend(task, run, detail, reason = null) {
    this.store.tx(() => {
      this.store.run('UPDATE runs SET detail=?,end_reason=COALESCE(?,end_reason) WHERE id=?', detail, reason, run.id);
      const code = reason ?? this.store.get('SELECT end_reason r FROM runs WHERE id=?', run.id).r;
      this.#inbox(task, run, code, `${REASON[code]}：${detail}`, false, null, false);
    });
    if (this.#ready) this.outbox.poke(this.store.task(task.id).parent);
    this.pump();
  }
  #reviewView(task) {
    if (task.review_of) return { review_of: task.review_of };
    if (!task.cross_review) return {};
    const { implementations, stopping, ...cross_review } = stateOf(task);
    return { cross_review };
  }

  #reviewAdvice(task, state, difficulty) {
    const options = reviewOptions(this.options(), task, state).filter(o => !this.#blocked.has(o.account));
    return this.#advice({ category: 'review', parent: task.parent, difficulty, options });
  }

  // 与 endRun 同一事务。原结果仍在各轮 runs 中，最终一轮交付时合并。
  #reviewEnded(task, run, reason, text, detail, refusal, self) {
    if (task.review_of) {
      const parent = this.store.task(task.review_of), state = stateOf(parent);
      if (state?.stage !== 'reviewing' || state.review_task_id !== task.id) return true;
      if (state.stopping) {
        this.#closeReview(parent, { ...state, stopped: true }, 'review_skipped', '主窗停止互审', self);
        return true;
      }
      const result = reason === 'done' && !refusal && parseReview(text);
      const failure = refusal ? '审阅拒答' : reason === 'done' ? '无法解析审阅结论' : '审阅' + REASON[reason] + ' ' + (detail || '');
      state.history.push({ round: state.round, task: task.id, ...(result || { verdict: 'ERROR', summary: brief(failure, 400) }) });
      if (result?.verdict === 'REVISE' && state.round <= state.max_rounds) {
        saveReview(this.store, parent.id, { ...state, stage: 'fixing' });
      } else {
        const pass = result?.verdict === 'PASS';
        this.#closeReview(parent, state, pass ? 'approved' : 'review_exhausted',
          pass ? null : result ? '已到返修上限' : brief(failure, 400), self);
      }
      return true;
    }
    const state = stateOf(task);
    if (!active(state)) return false;
    if (reason !== 'done' || refusal || !text.trim() || /【未完成】/.test(text)) {
      if (state.stage === 'implementing') {
        saveReview(this.store, task.id, { ...state, stage: 'review_skipped', reason: '实现未正常完成' });
        return false;
      }
      this.#closeReview(task, state, 'review_exhausted', '返修未完成：' + (detail || REASON[reason]), self);
      return true;
    }
    saveReview(this.store, task.id, { ...state, stage: 'reviewing', round: state.round + 1,
      review_task_id: null, implementations: [...(state.implementations ?? []), run.id] });
    return true;
  }

  #closeReview(task, state, stage, reason, self = false) {
    const run = this.store.lastRun(task.id);
    delete state.stopping;
    Object.assign(state, { stage, reason });
    saveReview(this.store, task.id, state);
    if (!run || !state.implementations) return;
    const summary = summaryOf(state);
    const results = state.implementations.map(id => this.store.get('SELECT result FROM runs WHERE id=?', id)?.result);
    if (!state.implementations.includes(run.id)) results.push(run.result);
    this.store.run('UPDATE runs SET result=?,ended_at=?,end_reason=? WHERE id=?',
      [...results.filter(Boolean), summary].join('\n\n'), this.now(), state.stopped ? 'stopped' : run.end_reason, run.id);
    this.#inbox(task, run, state.stopped ? 'stopped' : run.end_reason, brief(summary + ' ' + results[0], 400), self);
  }

  // 巡检从已提交的状态推进。派审关联和开返修轮各自原子落库，重启后不重复发送。
  async #advanceReview(task) {
    const state = stateOf(task);
    if (!reviewWaiting(state)) return;
    const run = this.store.lastRun(task.id);
    if (run.id !== state.implementations.at(-1)) return;
    if (state.stopping && state.review_task_id) {
      if (this.store.openRun(state.review_task_id)?.stopping) return; // 原停止链路仍在清理
      await this.stopTask({ task: state.review_task_id, why: '主窗停止互审' });
      if (active(stateOf(this.store.task(task.id))))
        this.store.tx(() => this.#closeReview(task, { ...state, stopped: true }, 'review_skipped', '主窗停止互审'));
      return;
    }
    const fixId = 'cross-fix-' + task.id + '-' + state.round;
    if (state.stage === 'fixing' && this.store.get('SELECT 1 FROM messages WHERE request_id=?', fixId)) {
      this.store.tx(() => this.#closeReview(task, state, 'review_exhausted', '返修未送达，不重复发送'));
      return;
    }
    const close = (stage, why) => this.store.tx(() => this.#closeReview(task, state, stage, why));
    if (state.stage === 'reviewing' && state.review_task_id) {
      const child = this.store.task(state.review_task_id);
      if (!child || this.store.lastEvent(child.id, 'cancelled')) close('review_exhausted', '审阅已取消');
      else if (!this.store.openRun(child.id) && (this.#pending(child.id) || this.store.lineWaiting(child.id)) &&
          (this.store.held().has(child.account) || this.#blocked.has(child.account) || this.now() - child.created_at > 300_000)) {
        await this.stopTask({ task: child.id, why: '审阅账号不可用或排队超时' });
        if (stateOf(this.store.task(task.id)).stage === 'reviewing') close('review_exhausted', '审阅账号不可用或排队超过五分钟');
      }
      return;
    }
    try {
      if (state.stage === 'fixing') {
        const review = this.store.lastRun(state.review_task_id);
        await this.#say(task.id, { automaticFix: true, tier: 'turn', text: fixPrompt(review.result),
          requestId: fixId });
        return;
      }
      const difficulty = task.difficulty === 'hard' ? 'hard' : 'normal';
      const advice = this.#reviewAdvice(task, state, difficulty), pick = advice.list[0];
      if (!pick) return close('review_skipped', '没有符合看板、权限和型号要求的可用异构账号');
      await this.#dispatch({
        requestId: 'cross-review-' + task.id + '-' + state.round, parent: task.parent,
        parentClient: task.parent_client, parentName: task.parent_name, category: 'review', difficulty,
        name: '互审 ' + state.round + ' · ' + task.name, cwd: task.cwd, paths: JSON.parse(task.paths),
        prompt: reviewPrompt(task, state, run.result), client: pick.client, account: pick.account,
        model: pick.model, effort: state.effort ?? pick.effort, chosenBy: 'main', reason: '自动跨家只读审阅',
      }, { task, state, advice });
    } catch (e) {
      // 发送结果不明且已开轮时由原续跑核对链路接管。
      if (this.store.lastRun(task.id)?.id === run.id && !stateOf(this.store.task(task.id)).review_task_id && state.stage === 'reviewing')
        close('review_skipped', '派审失败：' + brief(e.message));
      else if (state.stage === 'fixing' && !this.store.openRun(task.id) && reviewWaiting(stateOf(this.store.task(task.id))))
        close('review_exhausted', '返修未启动：' + brief(e.message));
    }
  }

  // self：主窗自己停的，记账但不再叫它
  #finish(task, run, { reason, text = '', detail = null, refusal = null, self = false, retryAt = null }) {
    const ended = this.store.tx(() => {
      if (!this.store.endRun(run, reason, { result: text || null, detail })) return false;
      this.store.run("UPDATE permissions SET resolved_at=?,decision='ended' WHERE task=? AND resolved_at IS NULL", this.now(), task.id);
      this.#stale(task.id, 'quiet', 'permission', 'line-wait', 'unverified', 'cleanup-stuck', 'background');
      if (refusal) this.#refused(task, refusal);
      if (reason === 'done' && task.retry_of) this.store.run('UPDATE refusals SET done_by=? WHERE task=? AND done_by IS NULL', `${task.client}/${task.model}`, task.retry_of);
      this.store.run('UPDATE runs SET retry_at=? WHERE id=?', retryAt, run.id);
      if ((task.cross_review || task.review_of) && this.#reviewEnded(this.store.task(task.id), run, reason, text, detail, refusal, self)) return true;
      const partial = refusal?.scope === 'partial';
      this.#inbox(task, run, partial ? 'partial-refusal' : reason, `${partial ? '做完，有一部分拒绝' : REASON[reason]}：${brief(reason === 'done' ? text : detail || text || '没有文字', 300)}`, self, null, false);
      return true;
    });
    if (!ended) return;
    this.#commands.delete(run.id);
    this.#over.delete(task.id); this.#terminal.delete(task.id); this.#idle.delete(run.id); this.#empty.delete(run.id); this.#doubts.delete(run.id); this.#cleanAt.delete(run.id);
    if (run.seq && this.engine?.up) this.engine.call('ack', task.agent_id, run.seq).catch(e => this.log(e.message));
    if (this.#ready && this.store.get("SELECT 1 FROM messages WHERE task=? AND state='pending'", task.id)) this.#lock(task.id, () => this.#sweep(task.id)).catch((e) => this.fault('核对插话出错', e));
    if (!self && this.#ready) this.outbox.poke(this.store.task(task.id).parent);
    if (reason === 'crashed') this.#checkStartupFailures(task);
    if (reason === 'done') this.#releaseLater(task.id);
    this.pump();
  }
  // 连续两个任务连会话都没建起来，多半是客户端升级后不兼容：暂停这个账号，等人验收。被线路挡下的轮次不算数
  #checkStartupFailures(task) {
    const rows = this.store.all(`SELECT r.end_reason reason, s.session_id sid FROM runs r JOIN tasks t ON t.id=r.task LEFT JOIN sessions s ON s.task=t.id
      WHERE t.account=? AND r.n=(SELECT MIN(n) FROM runs WHERE task=r.task AND end_reason IS NOT 'line') AND r.ended_at IS NOT NULL AND r.end_reason!='stopped' ORDER BY r.ended_at DESC,r.id DESC LIMIT 2`, task.account);
    if (rows.length === 2 && rows.every((r) => r.reason === 'crashed' && !r.sid)) this.pause({ account: task.account, reason: '连续两次没启动起来，可能是客户端升级后不兼容', auto: true });
  }
  // 做完后进程留一会儿方便马上续，到点收掉；会话还在，之后照样能续
  #releaseLater(id, at = this.now()) {
    clearTimeout(this.#release.get(id));
    const t = setTimeout(() => {
      this.#release.delete(id);
      this.#lock(id, async () => {
        if (this.store.openRun(id) || this.store.takenOver(id) || !this.engine?.up) return;
        if (await this.#talking(id)) return this.#releaseLater(id);
        await this.#killAll(id);
      }).catch((e) => this.log('收进程失败：' + e.message));
    }, Math.max(0, at + this.settings.releaseMinutes * 60_000 - this.now()));
    t.unref(); this.#release.set(id, t);
  }
  // 做完后它又自己在跑一轮（子代理晚交回，调度重启时也要认得出）就再等等；一直没动静照样收
  async #talking(id) {
    const run = this.store.lastRun(id), now = this.now(), stall = this.settings.subagentStallMs;
    if (!this.#late.has(id) && now - run.ended_at >= stall) return false;
    const snap = await this.engine.snapshot(this.store.task(id).agent_id).catch(() => null);
    if (!snap?.activeTurn || now - Math.max(run.ended_at, this.#activity(id)) >= stall) return false;
    this.#late.set(id, run.id);
    return true;
  }

  // 先落库再通知，通知失败也不丢
  #inbox(task, run, kind, summary, self = false, permission_id = null, poke = true) {
    // 定时任务没有主窗。只走待处理的用户通知，避免再给虚拟主窗发一次。
    const scheduled = task.request_id?.startsWith('cron:') && task.parent.startsWith('cron-');
    const id = this.store.insert('inbox', { task: task.id, run: run?.id ?? null, kind, summary, permission_id,
      for_user: scheduled ? 1 : 0, at: this.now(), notified: self || scheduled ? 'self' : null });
    this.store.event(task.id, 'inbox', { id, kind });
    if (this.#ready && !self && poke) this.outbox.poke(this.store.task(task.id).parent);
    return id;
  }

  // ---- 进程 ----
  #collect(id) {
    const dir = path.join(this.settings.data, 'runs', id);
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (!f.endsWith('.json')) continue;
      let r; try { r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      for (const [role, p] of [['wrapper', r.wrapper], ['main', r.child]]) if (p) this.store.run('INSERT OR IGNORE INTO processes(task,pid,started_at,role,image,at) VALUES(?,?,?,?,?,?)', id, p.pid, p.startedAt, role, p.image ?? null, r.at);
    }
  }
  // 返回没死掉的进程；空数组才算清干净
  async #killAll(id) {
    this.#collect(id);
    const left = await this.engine.host.killTask(id);
    this.store.event(id, 'processes-cleared', { left: left.length });
    await ensureDeviceServer(this.settings, this.log);
    return left;
  }

  // ---- 插话、续跑、停止 ----
  #task(id) {
    const exact = this.store.task(need(id, '任务编号'));
    if (exact) return exact;
    // 命令行可以只写编号前几位，撞了就不猜
    const rows = /^[0-9a-f-]{6,}$/.test(id) ? this.store.all("SELECT * FROM tasks WHERE id LIKE ? || '%'", id) : [];
    if (rows.length !== 1) throw new Rejected('TASK', '没有这个任务，或编号前缀不唯一：' + id);
    return rows[0];
  }
  // 带 by 的操作只能动自己名下的任务。中控台和命令行不带，不受限
  #own(task, by) { if (by && task.parent !== by) throw new Rejected('OWNER', `这个任务归「${task.parent_name ?? task.parent}」，要管它先转归属`); }
  #up() { if (!this.engine?.up) throw new Rejected('DOWN', '执行后台没在跑，稍后再试'); }

  async message({ task: id, text, tier = 'step', requestId, by, why, whyDetail }) {
    const task = this.#task(id); this.#own(task, by); need(text, '内容'); need(requestId, '请求编号');
    why = whyOf(why);
    if (!TIERS.includes(tier)) throw new Rejected('TIER', `插话方式只有 ${TIERS.map((t) => `${t}（${TIER_LABEL[t]}）`).join('、')}`);
    return this.#lock(task.id, () => this.#say(task.id, { text, tier, requestId, why, whyDetail, self: !!by && by === task.parent }));
  }
  // 往任务里发一句话，调用方已经拿着这个任务的锁。结局只有三种：送到了；确定没送到（记 failed，当前轮不受影响或有交代，同一编号能重试）；
  // 不知道（留在 pending，由 #verify 核，到期记 lost）
  async #say(id, { text, tier, requestId, automaticFix = false, why = null, whyDetail, self = false, merging = null }) {
    const task = this.store.task(id); // 等锁的工夫里可能换了会话
    if (task.review_of || (reviewWaiting(stateOf(task)) && !automaticFix))
      throw new Rejected('REVIEW', '交叉审阅期间请先停止互审再干预');
    const known = this.store.get('SELECT * FROM messages WHERE request_id=?', requestId);
    if (known) {
      if (known.task !== task.id || known.text !== text) throw new Rejected('DUPLICATE', '这个请求编号已经用在另一条消息上');
      if (known.state === 'lost') throw new Rejected('LOST', '这句话没核到送达，已经按没送到处理；要重说请换一个请求编号');
      if (known.state === 'pending') throw new Rejected('UNCERTAIN', '这句话送没送到还在核对，不重复发送');
      if (known.state === 'ok') return { task: task.id, wanted: known.wanted, effective: known.effective, label: TIER_LABEL[known.effective], duplicate: true, outcomeTracking: true };
    }
    if (this.store.lineWaiting(task.id)) throw new Rejected('QUEUED', `任务在等${this.#line(task)?.name ?? '线路'}恢复，稳了会自动开跑，开跑后再插话`);
    const waiting = this.store.continueWaiting(task.id);
    if (waiting) throw new Rejected('QUEUED', `任务等着续接（在等${waiting.why}），好了会自动开跑，开跑后再插话`);
    if (!this.store.lastRun(task.id)) throw new Rejected('QUEUED', '任务还在排队，没开始跑');
    this.#up();
    const draft = { known, merging, requestId, text }, open = this.store.openRun(task.id);
    this.#resetBackground(open, true);
    let effective = open ? adapters[task.client].tiers[tier] : 'turn', note = null, reminder = null;
    const rework = (via) => this.store.event(task.id, 'rework', { via, ref: requestId, why, detail: whyDetail?.trim() || null });
    if (!open) {
      if (!why && this.#needsWhy(task.id)) reminder = remind(task.id);
      // 先记原因再续：续跑失败时没有对应的插话记录，这条自然不作数
      rework('resume');
      await this.#resume(task, text, null, { draft });
    } else {
      if (this.store.stuck(open)) throw new Rejected('CLOSING', '任务要收尾了，正在清进程，现在不收插话。清干净后可以 resume');
      const stale = this.#unsendable(task);
      if (stale) {
        this.#notSent(this.#record(task, open, { ...draft, wanted: tier, effective }), stale, self);
        throw new Rejected('NOT_SENT', `话没发，任务照跑，当前这一轮没动。${stale}。可以等它做完再说；好了以后用同一个请求编号重试`);
      }
      const turn = async () => (await this.engine.snapshot(task.agent_id))?.activeTurn?.turnId;
      const before = await turn(), m = this.#record(task, open, { ...draft, wanted: tier, effective });
      let stopped = false;
      try {
        if (effective === 'restart') { await this.engine.cancel(task.agent_id, 'message-' + m.sent_as); stopped = true; }
        await this.engine.send(task.agent_id, text, effective === 'step' ? 'steer' : 'interrupt', m.sent_as, task.account);
      } catch (e) {
        await this.#sendFailed(task, open, m, e, { stopped, self });
        effective = 'turn'; note = '没能直接插进去，已经拿原话另续了一轮';
      }
      // 想并进当前轮，结果当前轮换了：说明实际是停下再续
      if (effective === 'step' && before) { const after = await turn().catch(() => null); if (after && after !== before) effective = 'restart'; }
    }
    this.store.run("UPDATE messages SET state='ok',effective=?,detail=NULL WHERE request_id=?", effective, requestId);
    this.store.event(task.id, 'message', { wanted: tier, effective });
    // 在跑时插话，只有主窗写了原因才算返工
    if (open && why && why !== 'none' && !merging) rework('say');
    this.store.touch(task.id);
    return { task: task.id, wanted: tier, effective, label: TIER_LABEL[effective], duplicate: false, outcomeTracking: true, ...(note ? { note } : {}), ...(reminder ? { reminder } : {}) };
  }
  // 底座一定不收话的原因，收就是 null。账号被暂停、按时间停用、额度低是派新活的规矩，不拦给在跑任务的插话
  #unsendable(task) {
    try { this.plan(); } catch (e) { return `账号名单或启动入口读不出来：${brief(e.message, 120)}`; }
    if (this.accounts.registryProblem) return brief(this.accounts.registryProblem, 160);
    if (this.#blocked.has(task.account)) return this.#bad ? `底座自检没过（${this.#bad}），修好之前收不了新的话` : '底座待更新（入口、线路或运行环境变了），换好之前收不了新的话';
    return this.accounts.registry().accounts.some((a) => a.id === task.account) ? null : `账号 ${task.account} 在登记里没有了`;
  }
  // 记下这句话正要发。没送到的重试用回原来那一行；底座按编号认重复，所以每次交给它的编号不一样
  #record(task, run, { known, merging = null, requestId, text, wanted, effective }) {
    const tries = (known?.tries ?? 0) + 1, sent_as = tries > 1 ? `${requestId}-try${tries}` : requestId;
    if (known) this.store.run("UPDATE messages SET run=?,wanted=?,effective=?,state='pending',at=?,sent_as=?,tries=?,detail=NULL,unsure_at=NULL WHERE id=?", run.id, wanted, effective, this.now(), sent_as, tries, known.id);
    else this.store.insert('messages', { task: task.id, run: run.id, merging, request_id: requestId, text, wanted, effective, state: 'pending', at: this.now(), sent_as, tries });
    return this.store.get('SELECT * FROM messages WHERE request_id=?', requestId);
  }
  // 确定没送到：记下来，告诉主窗。被并的任务放回排队
  #notSent(m, why, self = false) {
    const task = this.store.task(m.task), src = m.merging ? this.store.task(m.merging) : null;
    this.store.tx(() => {
      if (!this.store.run("UPDATE messages SET state='failed',detail=? WHERE id=? AND state='pending'", why, m.id).changes) return;
      this.store.event(task.id, 'delivery-failed', { message: m.id, why });
      const run = this.store.lastRun(task.id);
      if (src) this.#inbox(src, null, 'delivery-failed', `没并进「${task.name}」：${why}。它已放回排队，轮到了自己开跑，也可以重新 merge`, self, null, false);
      else this.#inbox(task, run, 'delivery-failed', `插话「${brief(m.text, 40)}」没送到：${why}。${run.ended_at ? '任务已经停了，可以 resume' : '任务照跑'}；同一个请求编号可以重试`, self, null, false);
    });
    if (!self && this.#ready) this.outbox.poke(task.parent);
    if (src) this.pump();
  }
  // 从这一刻起说不准送没送到。底座那次调用自己就可能等上一两分钟，客户端收下了才写进会话记录，所以期限从报错算起
  #unsure(m) { this.store.run('UPDATE messages SET unsure_at=COALESCE(unsure_at,?) WHERE id=?', this.now(), m.id); }
  // 发话出错。能补救的（当前轮已停、话确定没进去）拿原话另续一轮，正常返回；其余抛出去说清楚
  async #sendFailed(task, run, m, e, { stopped, self }) {
    const why = brief(e.message, 300), restart = m.effective === 'restart';
    this.#unsure(m);
    const CHECK = '送没送到正在核对：接回来后确定没送到的会补送，核不准的发消息告诉你。先别重说';
    if (!this.engine?.up) throw new Rejected('UNCERTAIN', ['UNREACHED', 'TIMEOUT'].includes(e.code) ? unheard(e, why, CHECK) : `和底座断开了（${why}），${CHECK}`);
    if (restart && !stopped) {
      // 取消就没成，话肯定没发。看看那一轮还在不在
      const snap = await this.engine.snapshot(task.agent_id).catch(() => null);
      if (!snap || snap.activeTurn) {
        this.#notSent(m, `当前这一轮没停下来（${why}）`, self);
        throw new Rejected('NOT_SENT', `当前这一轮没停下来（${why}），话没发，任务照跑。同一个请求编号可以重试`);
      }
      return this.#carryOn(task, run, m, why);
    }
    if (!DENIED.has(e.code)) throw new Rejected('UNCERTAIN', unheard(e, why, `送没送到正在核对，先别重说。${restart ? '确定没送到会拿原话另续一轮，说不准就停下来，都会发消息告诉你' : '核到了就算送达，没核到会发消息告诉你'}`));
    if (restart) return this.#carryOn(task, run, m, why);
    this.#notSent(m, why, self);
    throw new Rejected('NOT_SENT', `底座没收这句话：${why}。任务照跑，同一个请求编号可以重试`);
  }
  // 为了插话把当前轮停了，话却没进去：能续就拿原话另续一轮，续不了就收尾并告诉主窗。任务不能无声地停着
  async #carryOn(task, run, m, why) {
    // 等那一轮的结束事件先到，免得它落到新一轮头上
    for (let i = 0; i < 40 && !this.#terminal.has(task.id); i++) await sleep(50);
    run = this.store.openRun(task.id) ?? run;
    const text = await this.#lastText(task).catch(() => '');
    const end = (bad) => `为了插话停下了当前这一轮，话却没送到（${why}），也没能续上：${bad}。任务停在这里，会话还在，好了以后 resume 带上原话接着做`;
    const stop = (detail) => {
      this.store.run("UPDATE messages SET state='failed',detail=? WHERE id=?", why, m.id);
      this.store.event(task.id, 'delivery-failed', { message: m.id, why });
      if (m.merging) this.#inbox(this.store.task(m.merging), null, 'delivery-failed', `没并进「${task.name}」：${why}。它已放回排队，轮到了自己开跑`);
      return new Rejected('NOT_SENT', detail);
    };
    try {
      const bad = this.#unsendable(task);
      if (bad) throw new Rejected('UNAVAILABLE', bad);
      await this.#resume(task, m.text, null, { retry: true, draft: { ...m, known: m, requestId: m.request_id }, replace: { run, text, detail: '为了插话停下这一轮，话没直接送进去，拿原话另续了一轮' } });
    } catch (e) {
      if (!this.engine?.up) throw new Rejected('UNCERTAIN', `为了插话停下了当前这一轮，又和底座断开了（${brief(e.message, 200)}），接回来后会接着处理，先别重说`);
      const now = this.store.openRun(task.id);
      if (now && now.id !== run.id) throw new Rejected('UNCERTAIN', `为了插话停下了当前这一轮，拿原话另续了一轮，但没收到回执（${brief(e.message, 200)}），正在核对，先别重说`);
      const detail = end(brief(e.message, 300)), error = stop(detail);
      if (now) {
        // 收到一半底座断了：接回来只会按别的原因收尾，这句话的下落现在就说
        if (!await this.#closeOut(task, run, { reason: 'unclear', detail }) && !this.store.stuck(run)) this.#inbox(task, run, 'delivery-failed', detail);
      }
      else if (this.store.lastRun(task.id).id === run.id) this.#amend(task, run, detail, 'unclear'); // 开过新一轮的，那一轮自己记过账
      throw error;
    }
  }

  // ---- 核对没回执的话 ----
  // 这句话最后一次交给底座用的编号
  #sentAs(m) { return this.#carrier(m)?.message_id ?? m.sent_as ?? m.request_id; }
  // 底座有回执，或会话记录里已经有这句话，就是送到了。返回 null 是会话记录读不出来，还说不准。
  // deep 是要下结论了：一直翻到发这句话之前，免得后面过程太长把它漏掉
  async #arrived(m, deep = false) {
    // 续接过的任务会话已经换了，要查当时那一轮的
    const key = this.#sentAs(m), agent = this.store.get('SELECT agent FROM runs WHERE id=?', this.#carrier(m)?.id ?? m.run)?.agent ?? this.store.task(m.task).agent_id;
    if ((await this.engine.receipt('send:' + key))?.state === 'ok') return true;
    try {
      for (let cursor = null, i = 0; i < 50; i++) {
        const page = await this.engine.timeline(agent, { direction: cursor ? 'before' : 'tail', limit: 200, projection: 'projected', ...(cursor && { cursor }) });
        if (page.entries.some((x) => x.item.clientMessageId === key)) return true;
        if (!deep || !page.hasOlder || !page.startCursor || Date.parse(page.entries[0]?.timestamp) < m.at - 60_000) return false;
        cursor = page.startCursor;
      }
      return null;
    } catch { return null; }
  }
  #delivered(m, effective = m.effective) {
    this.store.run("UPDATE messages SET state='ok',effective=?,detail=NULL WHERE id=?", effective, m.id);
    if (m.merging) this.#merged(m);
  }
  // 合并的话送到了：被并的任务撤掉
  #merged(m) {
    const src = this.store.task(m.merging);
    if (src && this.#pending(src.id)) this.store.tx(() => {
      this.store.event(src.id, 'cancelled', { why: '合并已投递', merged: m.task });
      this.store.event(m.task, 'merged-in', { from: src.id, how: 'message' });
      this.#endWait(src.id, '等着续接的时候并进了别的任务');
    });
  }
  // 没核到送达，按没送到处理。unknown 是会话记录到最后也读不出来，其实不知道；quiet 是不用在这里叫主窗的
  #lose(m, { quiet = false, unknown = false } = {}) {
    const task = this.store.task(m.task), src = m.merging ? this.store.task(m.merging) : null, said = `「${task.name}」的插话「${brief(m.text, 40)}」`;
    const lost = this.store.tx(() => {
      if (!this.store.run("UPDATE messages SET state='lost',detail=? WHERE id=? AND state='pending'", unknown ? '不知道送没送到' : null, m.id).changes) return false;
      this.store.event(task.id, 'delivery-lost', { message: m.id, ...(unknown ? { unknown } : {}) });
      if (src) this.#inbox(src, null, 'delivery-failed', unknown ? `不知道并进「${task.name}」的话送没送到（会话记录一直读不出来），「${src.name}」已放回排队，轮到了自己开跑。「${task.name}」的结果里要是已经有这份活，就把「${src.name}」stop 掉`
        : `并进「${task.name}」的话没核到送达，那一轮已经结束，按没并成处理：它已放回排队，轮到了自己开跑`, false, null, false);
      else if (!quiet && !this.#toldUnverified(m)) this.#inbox(task, this.store.lastRun(task.id), 'delivery', unknown ? `不知道${said}送没送到（会话记录一直读不出来），没有自动重发。重说之前先看任务的回复里有没有照这句做；要重说换一个请求编号`
        : `${said}没核到送达，已按没送到处理，没有自动重发；要重说换一个请求编号`, false, null, false);
      return true;
    });
    if (!lost) return;
    if (this.#ready) this.outbox.poke(task.parent);
    if (src) this.pump();
  }
  // 在跑的这一轮里没回执的话，巡检时接着核。只有会话记录读得出、确实没有这句话，才算没送到；读不出来、新一轮正在启动都还说不准。
  // 并进来的等这一轮结束才定，免得同一份活做两遍
  async #verify(id) {
    const run = this.store.openRun(id);
    if (!run || run.stopping) return;
    for (const m of this.store.all("SELECT * FROM messages WHERE run=? AND state='pending'", run.id)) {
      const waited = this.now() - (m.unsure_at ?? m.at), due = waited >= this.settings.deliveryTimeoutMs, over = waited >= Math.max(this.settings.verifyTimeoutMs, this.settings.deliveryTimeoutMs);
      let deep = due && !(m.merging && this.#toldUnverified(m)), arrived = await this.#arrived(m, deep);
      if (arrived) { this.#delivered(m); continue; }
      if (m.effective === 'turn' || !due) continue;
      const task = this.store.task(id), snap = await this.engine.snapshot(task.agent_id).catch(() => null);
      if (!snap) { this.#doubt(run, '底座里查不到这个会话'); continue; } // 由这一轮自己的核对期限管
      // 状态是在跑、却没有当前轮：客户端正在起新一轮，话可能就在里面。一直起不来由核对期限管
      if (!snap.activeTurn && (snap.status === 'running' || snap.nextTurnPending)) { this.#doubt(run, '话发出去以后，客户端一直没起新一轮', false); continue; }
      const idle = !snap.activeTurn && !snap.pendingPermissions?.length, event = this.#terminal.get(id)?.event;
      if (m.effective === 'restart' && idle) {
        if (!deep) { deep = true; arrived = await this.#arrived(m, true); if (arrived) { this.#delivered(m); continue; } }
        if (arrived === null && !over) continue;
        const unknown = arrived === null;
        // 那一轮自己做完或出错了，话没进去：照常收尾
        if (['completed', 'failed'].includes(event)) { this.#lose(m, { unknown }); continue; }
        // 是为它停下的。确定没送到就拿原话续；说不准的、已经跟主窗说过不自动重发的，不重发，收尾说清楚
        if (!unknown && (m.merging || !this.#toldUnverified(m))) {
          try { await this.#carryOn(task, run, m, '一直没收到回执'); this.#delivered(m, 'turn'); this.#carried(m); }
          catch (e) { if (!(e instanceof Rejected)) throw e; this.#carried(m, run); }
          return;
        }
        // 先收尾再把话定下来：没收完（进程清不掉、底座断了）就接着挂着，被并的任务不会提前放出，话也不会没人提
        const closed = await this.#closeOut(task, run, { reason: 'unclear', detail: `为了插话「${brief(m.text, 40)}」停下了当前这一轮，${unknown ? '但会话记录一直读不出来，不知道这句话送没送到' : '话没送到'}，没有自动重发。先看任务的回复里有没有照这句做，没做就 resume 带上原话接着做` });
        if (closed) this.#lose(m, { quiet: true, unknown });
        return;
      }
      if (m.merging) this.#unverified(m, run);
      else if (arrived === false || over) this.#lose(m, { unknown: arrived === null });
    }
  }
  // 当场没插进去、事后拿原话续上的：主窗那边只听到「在核对」，要告诉它结果。from 是续的时候又没收到回执：真开了新一轮才说
  #carried(m, from = null) {
    const task = this.store.task(m.task), src = m.merging ? this.store.task(m.merging) : null, last = this.store.lastRun(task.id);
    if (from && (last.id === from.id || last.ended_at)) return; // 没续上的，收尾时已经说清
    this.#inbox(task, last, 'delivery-carried', `${src ? `「${src.name}」并进「${task.name}」的话` : `「${task.name}」的插话「${brief(m.text, 40)}」`}没能直接插进去，已经拿原话另续了一轮`
      + (from ? '，但这一轮也还没收到回执，正在核对，先别重说。没核到会再告诉你' : src ? '，算合并好了' : '，不用再重说'));
  }
  // 那一轮已经结束（final 是马上要结束）：没回执的话就此定下来。会话记录读不出来的还说不准，期限内由巡检接着核
  async #sweep(id, final = false) {
    if (!this.engine?.up) return; // 接回来时 recover 会定
    for (const m of this.store.all("SELECT * FROM messages WHERE task=? AND state='pending'", id)) {
      const carrier = this.#carrier(m), run = this.store.openRun(id);
      if (!final && run && run.id === (carrier?.id ?? m.run)) continue;
      const arrived = this.#keptByLine(m, carrier) || await this.#arrived(m, true);
      if (arrived) { this.#delivered(m); continue; }
      if (carrier?.retry_at) continue; // 等着自动再续的还会发，先不下结论
      const ended = this.store.get('SELECT ended_at at FROM runs WHERE id=?', carrier?.id ?? m.run)?.at ?? m.at;
      if (arrived === null && (final || this.now() - ended < this.settings.verifyTimeoutMs)) continue;
      this.#lose(m, { unknown: arrived === null });
    }
  }
  // 续跑的话被线路挡下算留住了，线路好了会再发
  #keptByLine(m, carrier) { return carrier?.end_reason === 'line' && this.store.lineWaiting(m.task); }
  async resume({ task, text = '接着做完刚才的任务。先看清已经做到哪一步，别重做。', requestId, by, why, whyDetail }) {
    const t = this.#task(task); this.#own(t, by);
    if (this.store.openRun(t.id) && !this.store.get('SELECT 1 FROM messages WHERE request_id=?', requestId)) throw new Rejected('RUNNING', '任务还在跑，要补充内容用插话');
    return this.message({ task: t.id, text, requestId, by, why, whyDetail });
  }

  // 续跑前的关卡：没被接管、账号还能用、目录没人占、旧进程全死、别处没人开着这个会话
  // draft 是主窗说的那句话，开轮次时一起记账；没有 draft 的是重发，用 requestId
  // replace 是要被顶掉的那一轮：条件都核过，关旧开新一笔记完，外面看不到中间「被停」的样子
  async #resume(task, text, requestId, { retry = false, draft = null, replace = null } = {}) {
    if (this.store.openRun(task.id) && !replace) throw new Rejected('RUNNING', '任务还在跑');
    const current = this.accounts.registry().accounts.find(a => a.id === task.account);
    if (!current || current.route !== task.route || current.client !== task.client) throw new Rejected('UNAVAILABLE', '账号或线路已变，不能续跑');
    if (this.store.takenOver(task.id)) throw new Rejected('TAKEN', '会话已接管到终端，先关掉那边再释放接管');
    const stale = this.#unsendable(task);
    if (stale) throw new Rejected('UNAVAILABLE', `现在续不了：${stale}`);
    const options = this.options(), option = options.find((o) => o.account === task.account);
    if (!option?.available) throw new Rejected('UNAVAILABLE', `${task.account} 现在不能用：${option?.blocked ?? '登记里没有了'}`, options.filter((o) => o.available));
    const busy = this.blocker(task, { queue: false });
    if (busy) throw new Rejected('CONFLICT', `要改的目录正被「${busy.name}」占着`);
    const session = this.store.session(task.id);
    if (!session) throw new Rejected('SESSION', '上次没建起会话，没法续，请重新派');
    clearTimeout(this.#release.get(task.id));
    // 正常做完、进程还由我们的后台管着的，直接接；其余一律先清干净
    if (this.store.lastRun(task.id).end_reason !== 'done') {
      const left = await this.#killAll(task.id);
      if (left.length) throw new Rejected('ALIVE', `旧进程还没死干净（${left.map((p) => p.pid).join('、')}），不续跑`);
    }
    const held = await this.sessionHolders(session, task.id);
    if (held.length) throw new Rejected('HELD', `这个会话正在别处开着（进程 ${held.join('、')}），不续跑`);
    await this.engine.watch(task.agent_id);
    const last = this.store.lastRun(task.id);
    const cursor = (await this.engine.timeline(task.agent_id, { direction: 'tail', limit: 1, projection: 'projected' })).endCursor;
    if (this.blocker(task, { queue: false })) throw new Rejected('CONFLICT', '目录或设备已占用');
    let said = null;
    const run = this.store.tx(() => {
      this.store.run('UPDATE runs SET retry_at=NULL WHERE id=?', last.id);
      if (replace) {
        this.store.endRun(replace.run, 'stopped', { result: replace.text || null, detail: replace.detail });
        this.store.run("UPDATE permissions SET resolved_at=?,decision='ended' WHERE task=? AND resolved_at IS NULL", this.now(), task.id);
        this.#stale(task.id, 'quiet', 'permission');
        this.#terminal.delete(task.id); this.#over.delete(task.id);
        for (const map of [this.#idle, this.#empty, this.#doubts]) map.delete(replace.run.id);
      }
      const run = this.store.startRun(task.id, { generation: this.engine.generation, session, prompt: text, retry, cursor: JSON.stringify(cursor ?? null), seq: last.seq ?? 0 });
      if (draft) requestId = (said = this.#record(task, run, { wanted: 'turn', ...draft, effective: 'turn' })).sent_as;
      this.store.run('UPDATE runs SET message_id=? WHERE id=?', requestId, run.id);
      return this.store.openRun(task.id);
    });
    const failed = (why) => { if (said) this.store.run("UPDATE messages SET state='failed',detail=? WHERE id=?", why, said.id); };
    try {
      // 会话进程一退就不收话的客户端：先让底座按原会话重开，不然停过、或收过进程的任务再也续不上
      if (adapters[task.client].reopenBeforeResume) await this.engine.reopen(task.agent_id);
      await this.engine.send(task.agent_id, text + (adapters[task.client].promptNote ?? ''), 'interrupt', requestId, task.account);
      this.store.run("UPDATE runs SET phase='sent' WHERE id=?", run.id);
      this.#collect(task.id);
    } catch (e) {
      const why = '没续起来：' + brief(e.message, 400);
      if (this.engine?.up && DENIED.has(e.code)) {
        failed(brief(e.message, 300));
        this.#unstart(task, run, e.message);
        throw new Rejected('NOT_SENT', `底座没收：${brief(e.message, 300)}。没有开新一轮，任务还是原来的样子，同一个请求编号可以重试`);
      }
      if (this.engine?.up && e.code !== 'UNCERTAIN' && this.#lineBlocked(task, e.message)) { await this.#killAll(task.id); return this.#lineWait(task, run, why); }
      // 超时、断线这些说不清的：话可能已经到了，AI 可能正在干。不停它、不当没送到，交给巡检核
      if (said) this.#unsure(said);
      throw new Rejected('UNCERTAIN', unheard(e, brief(e.message, 300), '续没续上正在核对，先别重说。没续上会发消息告诉你'));
    }
  }
  // 不在本任务作业对象里、命令行又带着这个会话编号的 AI 进程
  async sessionHolders(session, id) {
    const mine = new Set((await this.engine.host.taskProcesses(id)).map((p) => p.pid));
    const script = `Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%${session.replace(/[^a-zA-Z0-9-]/g, '')}%'" | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`;
    const { stdout } = await exec(pwsh(), ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 20_000, windowsHide: true });
    // 有的账号用自己的命令名启动，进程名可能就是那个命令名
    const aliases = this.accounts.registry().accounts.filter((a) => adapters[a.client]?.runsAsCommand && a.command).map((a) => a.command.replace(/[^A-Za-z0-9_-]/g, ''));
    const ai = new RegExp(`^(${[...Object.keys(adapters), 'node', ...aliases.filter(Boolean)].join('|')})`, 'i');
    return stdout.split(/\r?\n/).map((l) => l.trim().split(' ')).filter(([pid, name]) => pid && !mine.has(+pid) && ai.test(name)).map(([pid]) => +pid);
  }

  // 还在排队（没开过会话）的任务换一个 AI、模型或档位，也能改类别。照派活同一套把关，不合格就退回，原任务不动。
  async reassign(input) {
    let task = this.#task(input.task); this.#own(task, input.by);
    if (task.review_of) throw new Rejected('REVIEW', '自动审阅任务不能改派');
    return this.#lock(task.id, async () => {
      task = this.store.task(task.id);
      if (!this.#pending(task.id)) throw new Rejected('STARTED', '这个任务已经开跑或被停，不能改派；要换人就停掉后重新派');
      const spec = { client: input.client ?? null, model: input.model ?? null, effort: input.effort ?? null, account: input.account ?? null, category: input.category?.trim() || task.category,
        chosenBy: input.chosenBy ?? null, reason: input.reason ?? null, userQuote: input.userQuote?.trim() || null, ...(input.allowSkip === true ? {allowSkip:true} : {}), companyConfirmed: input.companyConfirmed === true, retryOf: task.retry_of, ...difficultyOf(input) };
      const unchecked = needDifficulty(spec, input.shell);
      const actor = { sessionId: input.by, client: this.#clientOf(input.by) };
      const advice = this.#advice({ category: spec.category, difficulty: spec.difficulty ?? task.difficulty, parent: task.parent, exclude: this.#refusedAccounts(task.retry_of), except: task.id });
      const context = { filterQuota: rows => this.#backgroundRows(rows, task.parent), prefer: this.#prefer(advice), companyFallback: (account) => this.#refusedBefore(task.retry_of, account), unloaded: this.#unloaded, named: await this.#named(spec, actor),
        boardNamed: advice.list.some((x) => x.account === spec.account && x.namedByBoard) };
      const skipAuthorization = await this.#consent(spec, actor, context);
      const picked = this.accounts.select(spec, { ...context, skipAuthorization, paused: this.store.paused() });
      const boardNote = this.#boardVerdict(advice, spec, picked, { retryOf: task.retry_of, parent: task.parent, difficulty: spec.difficulty ?? task.difficulty });
      if (!['user', 'main'].includes(spec.chosenBy)) throw new Rejected('MISSING', '写明是谁选的：user（用户点名）或 main（主窗指定）');
      if (spec.chosenBy === 'user' && !spec.userQuote) throw new Rejected('MISSING', '用户点名要附上用户原话');
      need(spec.reason, '改派的理由');
      const route = this.accounts.registry().accounts.find((a) => a.id === picked.account).route;
      const from = [task.account, task.model, task.effort].filter(Boolean).join('/');
      this.reserveQuotaConsent(skipAuthorization, 'reassign', task.id, createHash('sha256').update(JSON.stringify(spec)).digest('hex'));
      this.store.tx(() => {
        this.store.run('UPDATE tasks SET client=?,account=?,model=?,effort=?,route=?,chosen_by=?,reason=?,user_quote=?,pick_how=?,difficulty=COALESCE(?,difficulty),category=? WHERE id=?',
          picked.client, picked.account, picked.model, picked.effort, route, spec.chosenBy, spec.reason, spec.userQuote, picked.how, spec.difficulty ?? null, spec.category, task.id);
        this.store.event(task.id, 'reassigned', { from, to: [picked.account, picked.model, picked.effort].filter(Boolean).join('/'), reason: spec.reason, skipAuthorization: picked.skipAuthorization,
          ...(spec.category !== task.category ? { category: [task.category, spec.category] } : {}) });
      });
      this.pump();
      return this.#dispatchReceipt(this.store.task(task.id), [picked.caution, picked.avoided, picked.misfit, picked.unused, unchecked, picked.boardNamed, boardNote, this.#laneNote(spec.category, advice.board)], advice);
    });
  }

  // 目标的型号或档位做不了并过来的活的原因。只拦不够的，强过头的不拦；目标自己的活不比它简单就是够
  #tooHard(src, dst) {
    if (!isDifficulty(src.difficulty) || (dst.difficulty && !harder(src.difficulty, dst.difficulty))) return null;
    const model = this.options().filter((o) => o.client === dst.client).flatMap((o) => o.models).find((m) => m.model === dst.model);
    return tooWeak(src.difficulty, { grade: this.accounts.grade(dst.client, dst.model), efforts: model?.efforts ?? [dst.effort].filter(Boolean), effort: dst.effort ?? model?.fixedEffort });
  }
  // 并进更难的活，目标的难度跟着提
  #raise(dst, src) { if (dst.difficulty && harder(src.difficulty, dst.difficulty)) this.store.run('UPDATE tasks SET difficulty=? WHERE id=?', src.difficulty, dst.id); }

  // 合并：把还在排队的 from 并进 into。into 也在排队就把正文并进去；into 在跑就作为补充说明发给它（当前步骤后生效）。
  // from 随后撤掉，状态显示「已合并」。两个都得归同一个主窗。
  async merge({ from, into, note = null, by }) {
    let src = this.#task(from), dst = this.#task(into); this.#own(src, by); this.#own(dst, by);
    if (src.review_of || dst.review_of || active(stateOf(src)) || reviewWaiting(stateOf(dst)))
      throw new Rejected('REVIEW', '不能合并正在互审的任务或撤掉待审任务');
    // 两把锁按编号大小拿，甲并乙和乙并甲同时来也不会互等
    const [first, second] = [src.id, dst.id].sort();
    if (src.id === dst.id) throw new Rejected('SAME', '不能把任务并进它自己');
    const queued = (t) => this.#pending(t.id);
    return this.#lock(first, () => this.#lock(second, async () => {
      src = this.store.task(src.id); dst = this.store.task(dst.id);
      const held = this.#merging(src.id);
      if (held) throw new Rejected('UNCERTAIN', `上次并进「${this.store.task(held.task).name}」的话送没送到还在核对，等那一轮结束就有结论，先不重复合并`);
      const busy = this.#merging(dst.id);
      if (busy) throw new Rejected('UNCERTAIN', `「${dst.name}」自己有没有并进「${this.store.task(busy.task).name}」还在核对，等那一轮结束再合并`);
      if (!queued(src)) throw new Rejected('STARTED', `「${src.name}」已经开跑或被停，只有排队中的任务能并进别的任务`);
      const tooHard = this.#tooHard(src, dst);
      if (tooHard) throw new Rejected('MISFIT', `没并：「${src.name}」是「${DIFFICULTIES[src.difficulty]}」的活，「${dst.name}」做不了：${tooHard}。各跑各的，或换个够用的型号`);
      const extra = `【合并进来的任务「${src.name}」】${note ? '（' + note + '）' : ''}\n${this.#promptOf(src)}`;
      const place = () => {
        if (queued(dst)) {
          const paths = [...new Set([...JSON.parse(dst.paths), ...JSON.parse(src.paths)])];
          const devices = [...new Set([...JSON.parse(dst.devices || '[]'), ...JSON.parse(src.devices || '[]')])];
          this.store.tx(() => {
            this.store.run('UPDATE tasks SET prompt=?,paths=?,devices=? WHERE id=?', dst.prompt + '\n\n' + extra, JSON.stringify(paths), JSON.stringify(devices), dst.id);
            this.#raise(dst, src);
            this.store.event(src.id, 'cancelled', { why: '合并进' + dst.name, merged: dst.id });
            this.store.event(dst.id, 'merged-in', { from: src.id, name: src.name, how: 'prompt' });
            this.#endWait(src.id, `等着续接的时候并进了「${dst.name}」`);
          });
          return 'prompt';
        }
        if (this.store.openRun(dst.id)) return 'message';
        throw new Rejected('ENDED', `「${dst.name}」已经结束，要让它接着做用 resume`);
      };
      const result = place();
      if (result === 'message') {
        // 上次合并的话丢了、被拒了的，换个编号再合
        const gone = this.store.get("SELECT COUNT(*) n FROM messages WHERE merging=? AND state IN ('lost','failed')", src.id).n;
        try {
          await this.#say(dst.id, { text: extra + '\n\n做完原来的活之后接着把这部分也做了，回报里分开说。', tier: 'step', requestId: 'merge-' + src.id + (gone ? '-' + gone : ''), self: !!by && by === dst.parent, merging: src.id });
        } catch (e) {
          if (e.code === 'NOT_SENT') { this.pump(); throw new Rejected('NOT_SENT', `没并成，「${src.name}」已放回排队，轮到了自己开跑，也可以重新合并。${e.message}`); }
          if (e.code === 'UNCERTAIN') throw new Rejected('UNCERTAIN', `还不知道并没并成，「${src.name}」先不开跑，等「${dst.name}」这一轮结束再定。${e.message}`);
          throw e;
        }
      }
      if (result === 'message') this.store.tx(() => {
        this.store.event(src.id, 'cancelled', { why: `合并进「${dst.name}」`, merged: dst.id });
        this.#raise(dst, src);
        this.store.event(dst.id, 'merged-in', { from: src.id, name: src.name, how: result });
        this.#endWait(src.id, `等着续接的时候并进了「${dst.name}」`);
      });
      this.pump();
      return { from: this.view(this.store.task(src.id)), into: this.view(this.store.task(dst.id)), how: result === 'prompt' ? '并进排队任务的正文' : '作为补充说明发给在跑的任务' };
    }));
  }

  async stopTask({ task: id, why = null, by }) {
    let task = this.#task(id); this.#own(task, by);
    return this.#lock(task.id, async () => {
      task = this.store.task(task.id);
      const run = this.store.openRun(task.id);
      const state = stateOf(task);
      if (active(state) && !run) {
        if (state.stage === 'reviewing' && state.review_task_id) {
          saveReview(this.store, task.id, { ...state, stopping: true });
          await this.stopTask({ task: state.review_task_id, why });
        }
        const latest = stateOf(this.store.task(task.id));
        if (active(latest)) this.store.tx(() => this.#closeReview(task, { ...latest, stopped: true }, 'review_skipped', '主窗停止互审', by === task.parent));
      }
      this.store.run('UPDATE runs SET retry_at=NULL WHERE task=?', task.id);
      if (!run) {
        if (this.store.lineWaiting(task.id) || this.#pending(task.id)) { this.store.event(task.id, 'cancelled', { why }); this.#stale(task.id, 'line-wait', 'continue-wait'); this.#endWait(task.id, '等着续接的时候停了，没换会话'); this.pump(); }
        return this.view(task);
      }
      this.#up();
      this.store.run('UPDATE runs SET stopping=? WHERE id=?', why ?? '要求停止', run.id);
      this.store.event(task.id, 'stop-requested', { why });
      // 先让它体面停下，把中断写进会话；5 秒不理就直接整组停
      await Promise.race([this.engine.cancel(task.agent_id, 'stop-' + run.id).catch(() => {}), sleep(5000)]);
      if (await this.#closeOut(task, run, { reason: 'stopped', detail: why, self: by === task.parent })) return this.view(task);
      const stuck = this.store.stuck(run);
      throw new Rejected('ALIVE', stuck ? `有进程没停掉：${stuck.left.join('、')}。目录和设备先占着，调度接着清，清干净了自动放开并告诉你`
        : '停到一半和底座断开了，接回来后会接着停');
    });
  }

  async permit({ id, decision, response, by }) {
    const p = this.store.get('SELECT * FROM permissions WHERE id=?', need(id, '授权编号'));
    if (!p || p.resolved_at) throw new Rejected('PERMISSION', p ? '这条已经处理过了' : '没有这条授权请求');
    this.#own(this.store.task(p.task), by);
    if (!['allow', 'deny'].includes(decision)) throw new Rejected('PERMISSION', '只能 allow 或 deny');
    this.#up();
    const agent = this.store.task(p.task).agent_id;
    const snap = await this.engine.snapshot(agent);
    if (p.agent !== agent || p.run !== this.store.openRun(p.task)?.id || !snap?.pendingPermissions?.some(q => q.id === id))
      throw new Rejected('PERMISSION', '授权已撤销或不属于当前轮');
    await this.engine.permit(agent, id, { ...(response ?? {}), behavior: decision });
    this.store.run('UPDATE permissions SET resolved_at=COALESCE(resolved_at,?),decision=? WHERE id=?', this.now(), decision, id);
    this.#resolved(this.store.task(p.task), id);
    if (!this.store.pendingPermissions(p.task).length) this.#stale(p.task, 'permission');
    this.store.event(p.task, 'permission-resolved', { id, decision }); this.store.touch(p.task);
    return { id, decision };
  }

  // ---- 巡检、后台掉线、重启核对 ----
  cron(args) { return this.schedules.command(args); }
  wakeup(args) { return this.schedules.wake.command(args); }

  async tick() {
    if (this.#ticking || this.#closing) return;
    this.#ticking = true;
    try {
      if (!this.engine?.up) return await this.#revive();
      if (!this.#ready) return;
      await this.schedules.tick().catch(e => this.fault('定时任务检查失败', e));
      // 一个任务核对出错，不耽误别的
      for (const run of this.store.openRuns()) await this.#check(run).catch((e) => this.fault('核对任务出错', e));
      // 那一轮已经结束、话却还没定下来的（比如安排了自动再续又没续成），在这里定
      for (const { task } of this.store.all("SELECT DISTINCT m.task FROM messages m WHERE m.state='pending' AND NOT EXISTS(SELECT 1 FROM runs r WHERE r.id=m.run AND r.ended_at IS NULL)"))
        if (!this.#locks.has(task)) await this.#lock(task, () => this.#sweep(task)).catch((e) => this.fault('核对插话出错', e));
      for (const { id } of this.store.pendingReviews()) {
        if (!this.#locks.has(id) && !this.#closing)
          await this.#lock(id, () => this.#advanceReview(this.store.task(id))).catch(e => this.fault('互审出错', e));
      }
      await this.#followRegistry().catch((e) => this.fault('跟随总登记出错', e));
      await this.pump();
    } finally { this.#ticking = false; this.outbox.sweep(); }
  }
  async #check(run) {
    if (this.#locks.has(run.task)) return;
    const stuck = this.store.stuck(run);
    if (stuck) { // 只差清进程，别的都不用再核
      if (this.now() - (this.#cleanAt.get(run.id) ?? 0) >= this.settings.cleanupRetryMs)
        await this.#lock(run.task, async () => { const now = this.store.openRun(run.task); if (now?.id === run.id) await this.#closeOut(this.store.task(run.task), now, stuck); });
      return;
    }
    let failed = null;
    this.#doubted.delete(run.id);
    try { await this.#look(run); }
    catch (e) { failed = e; if (this.engine?.up) this.#doubt(run, '核对时出错：' + brief(e.message, 120), false); }
    const now = this.store.openRun(run.task);
    // 这一遍核下来没有疑点，之前那次就是偶然失手（比如在等子代理时查询超时一次），不接着计时
    if (now?.id === run.id && now.phase === 'sent' && !this.#doubted.has(run.id)) return this.#sure(run);
    // 反复核都核不清的，到期收尾。至少核过三次，免得调度刚重启就拿旧时间下结论
    if (now?.id === run.id && now.unverified_at && this.engine?.up) {
      const times = (this.#doubts.get(run.id) ?? 0) + 1;
      this.#doubts.set(run.id, times);
      if (times >= 3 && this.now() - now.unverified_at >= this.settings.verifyTimeoutMs) await this.#lock(run.task, () => this.#giveUp(this.store.task(run.task), run.id));
    }
    if (failed) throw failed;
  }
  async #look(run) {
    const task = this.store.task(run.task);
    let s = statusOf(this.store, task, this.#statusOpts());
    // 提前两个巡检周期查：等列表已经显示「没动静」再查就晚了
    if (s.lastActivityAt && this.now() - s.lastActivityAt > this.settings.quietMinutes * 60_000 - 2 * (this.settings.tickMs ?? 10_000)) {
      const told = !!this.store.get("SELECT 1 FROM inbox WHERE run=? AND kind='quiet'", run.id);
      // 提醒过了之后每分钟最多再看一次，让列表跟着实际走
      if ((!told || this.now() - (this.#peeked.get(run.id) ?? 0) >= 60_000) && this.#subagentActive(task, run)) s = statusOf(this.store, task, this.#statusOpts());
      if (s.quiet && !told) this.#inbox(task, run, 'quiet', `${s.note}，没停它，看看要不要插话或停掉`);
    }
    if (run.stopping) return this.stopTask({ task: run.task, why: run.stopping });
    if (run.phase !== 'sent' || run.generation !== this.engine.generation)
      return this.#recoverOne(run, 0, []);
    if (this.store.get("SELECT 1 FROM messages WHERE run=? AND state='pending'", run.id)) {
      await this.#lock(task.id, () => this.#verify(task.id));
      if (this.store.openRun(task.id)?.id !== run.id) return;
    }
    if (this.#terminal.has(task.id)) { await this.#lock(task.id, () => this.#settle(task)); return; }
    await this.engine.host.taskProcesses(task.id);
    const busy = await this.#reconcile(task, run);
    if (busy) await this.#lock(task.id, () => this.#remind(task, run, busy));
  }
  // 总登记加减了账号或修改了账号配置：没任务在跑时重开后台换上新名单；若连续被其他在跑任务饿着超宽限期，pump() 自动排空新任务让它尽快换代
  async #followRegistry() {
    if (this.#reloading || !this.engine?.up || !this.#ready) return false;
    const plan = this.plan();
    if (plan.bad.length || plan.reasons.length || !plan.changed.length || this.store.openRuns().length || this.#closing ||
        this.store.get('SELECT 1 FROM runs WHERE retry_at IS NOT NULL') || this.#locks.size) return false;
    this.#reloading = true;
    this.#ready = false;
    try {
      const old = this.engine; this.engine = null; this.#downAt = this.now();
      // 没起来不要紧，巡检会按退避再试
      await old.stop().catch((e) => this.log('换名单时旧后台没按时退：' + e.message));
      try { await this.#startEngine(); await this.#attach(); this.store.event(null, 'registry-reloaded', {}); return true; }
      catch (e) { this.fault('换名单后执行后台没起来', e); return false; }
    } finally { this.#reloading = false; }
  }

  // 连接断开和作业死亡是两件事。先冻结派活，仅凭换代和旧进程消失结案。
  async #onDown(why) {
    if (this.#closing) return;
    this.#ready = false;
    this.#buffer = [];
    this.#terminal.clear();
    this.#commands.clear();
    this.store.event(null, 'backend-down', { why });
    this.#downAt = this.now();
    await Promise.allSettled([...this.#locks.values()]);
    await this.#revive();
  }
  // 重开执行后台：越试隔得越久，10 分钟内试满还不行就停下报警，等人处理后重启调度程序。没到时间就交给下次巡检。
  async #revive() {
    if (this.#closing || this.#reviving || this.#gaveUp || this.engine?.up || this.#locks.size) return;
    const waits = this.settings.backendRetryMs ?? [0, 5_000, 30_000], now = this.now();
    this.#restarts = this.#restarts.filter((t) => now - t < 600_000);
    const n = this.#restarts.length;
    if (n >= waits.length) {
      this.#gaveUp = true; const m = `执行后台 10 分钟内重开 ${n} 次都没稳住，已停下。看 logs/paseo-output.log，处理后重启调度程序`;
      this.#alert('backend', m); this.log(m); this.store.event(null, 'backend-gave-up', {}); this.outbox.alert('backend-' + now, m); return;
    }
    if (now - this.#downAt < waits[n]) return;
    this.#restarts.push(now); this.#reviving = true;
    try { await this.#startEngine(); await this.#attach(); this.store.event(null, 'backend-up', {}); this.pump(); }
    catch (e) { this.fault('执行后台没重开起来', e); }
    finally { this.#reviving = false; this.#downAt = this.now(); }
  }

  // 同代接回原任务；换代核对旧进程是否已退出。
  async recover() {
    const boot = this.now() - os.uptime() * 1000, report = [];
    for (const run of this.store.openRuns()) {
      try { await this.#recoverOne(run, boot, report); }
      catch (e) { this.#doubt(run, '重启后核对出错：' + brief(e.message, 120)); report.push({ task: run.task, state: 'error' }); this.fault('重启后核对任务出错，留给巡检再看', e); }
    }
    for (const m of this.store.all("SELECT * FROM messages WHERE state='pending'")) {
      const carrier = this.#carrier(m);
      const r = await this.engine.receipt('send:' + this.#sentAs(m));
      const run = this.store.openRun(m.task);
      // 控制权在底座等所有在途写结束后授予。只有同代、同轮且确实无回执才补送。
      if (!r && run?.id === m.run && run.generation === this.engine.generation && run.phase === 'sent' && !run.stopping && !this.store.stuck(run) && !this.#toldUnverified(m)) {
        if (await this.#lock(m.task, () => this.#resend(run, m))) continue;
      }
      // 续跑的话被线路挡下算留住了，和当场插话时一样记 ok
      const arrived = r?.state === 'ok' || this.#keptByLine(m, carrier) || await this.#arrived(m, true);
      if (arrived) { this.#delivered(m); continue; }
      this.#unsure(m);
      // 会话记录读不出来的还说不准；停下再续的到期可能拿原话续，这时候不能说「没有自动重发」。都留给巡检定
      if (run && run.id === (carrier?.id ?? m.run)) { if (arrived === false && m.effective !== 'restart') this.#unverified(m, run); }
      else if (arrived === false && !carrier?.retry_at) this.#lose(m, { quiet: true }); // 等着自动再续的还会发，先不下结论
    }
    for (const m of this.store.all("SELECT * FROM messages WHERE merging IS NOT NULL AND state='ok'")) this.#merged(m);
    if (report.length) this.store.event(null, 'recovered', report);
    return report;
  }
  // 断线前没交出去的话补送。先看发不发得进去再停当前轮。返回 true 是这句话有结局了
  async #resend(run, m) {
    const task = this.store.task(m.task), restart = m.effective === 'restart';
    const settle = async (why) => {
      // 断线前可能已经把当前轮停了
      const snap = restart ? await this.engine.snapshot(task.agent_id).catch(() => null) : null;
      if (!snap || snap.activeTurn || snap.nextTurnPending || this.#terminal.get(task.id)?.event === 'completed') { this.#notSent(m, why); return true; }
      try { await this.#carryOn(task, run, m, why); this.#delivered(m, 'turn'); this.#carried(m); return true; }
      catch (e) { if (!(e instanceof Rejected)) throw e; this.#carried(m, run); return e.code === 'NOT_SENT'; }
    };
    const stale = this.#unsendable(task);
    if (stale) return settle(stale);
    try {
      if (restart) await this.engine.cancel(task.agent_id, 'message-' + this.#sentAs(m));
      await this.engine.send(task.agent_id, m.text, m.effective === 'step' ? 'steer' : 'interrupt', this.#sentAs(m), task.account);
      this.store.run("UPDATE messages SET state='ok' WHERE id=?", m.id);
      return true;
    } catch (e) {
      this.fault('补送未提交的插话失败', e);
      return this.engine?.up && DENIED.has(e.code) ? settle(brief(e.message, 300)) : false;
    }
  }
  // 最后带着这句话的那一轮：续跑被线路挡下或自动再续时会换编号重发。并进当前轮的插话没有
  #carrier(m) {
    return this.store.all('SELECT * FROM runs WHERE task=? AND message_id IS NOT NULL ORDER BY n', m.task)
      .findLast((r) => r.message_id === (m.sent_as ?? m.request_id) || r.message_id.replace(/(-line\d+|-retry)+$/, '') === (m.sent_as ?? m.request_id));
  }
  // 这一轮还在跑、核不准送没送到：交给派活的主窗定，同一条只说一次
  #toldUnverified(m) { return !!this.store.get("SELECT 1 FROM events WHERE task=? AND kind='delivery-unverified' AND json_extract(data,'$.message')=?", m.task, m.id); }
  #unverified(m, run) {
    if (this.#toldUnverified(m)) return;
    const task = this.store.task(m.task), src = m.merging ? this.store.task(m.merging) : null;
    this.store.tx(() => {
      this.store.event(task.id, 'delivery-unverified', { message: m.id });
      this.#inbox(task, run, 'delivery', src ? `「${src.name}」并进「${task.name}」的话没核到送达。为免同一份活做两遍，「${src.name}」先不开跑，等「${task.name}」这一轮结束再定：核到了算合并，没核到就自己开跑`
        : `「${task.name}」的插话「${brief(m.text, 40)}」没核到送达。这一轮还在跑，没有自动重发；要不要重说由你决定：先看任务的回复里有没有照这句做，重说换一个请求编号`, false, null, false);
    });
    this.outbox.poke(task.parent);
  }
  async #recoverOne(run, boot, report) {
    const task = this.store.task(run.task);
    if (this.store.openRun(task.id)?.id !== run.id) return;
    this.#collect(task.id);
    if (this.store.takenOver(task.id) || this.store.stuck(run)) return;
    if (run.generation === this.engine.generation && run.agent !== task.agent_id) throw new Error('任务映射待核对');
    if (run.generation === this.engine.generation) {
      if (run.stopping) return this.stopTask({ task: task.id, why: run.stopping });
      if (run.phase === 'prepared' || run.phase === 'sending') {
        const key = run.message_id ? 'send:' + run.message_id : 'create:' + task.id + ':' + run.n;
        if (!await this.engine.receipt(key)) {
          try {
            if (run.message_id) {
              await this.engine.watch(task.agent_id);
              await this.engine.send(task.agent_id, run.prompt, 'interrupt', run.message_id, task.account);
            } else return await this.#lock(task.id, () => this.#create(task, run, run.prompt ?? task.prompt));
          } catch (e) {
            if (this.engine?.up && DENIED.has(e.code)) return this.#denied(task, run, e.message);
            if (!this.#lineBlocked(task, e.message)) throw e;
            await this.#killAll(task.id);
            return this.#lineWait(task, run, brief(e.message, 600));
          }
        }
      }
      await this.engine.watch(task.agent_id);
      const identity = await this.engine.snapshot(task.agent_id);
      const processes = await this.engine.host.taskProcesses(task.id);
      const recorded = () => processes.some(p => this.store.get('SELECT 1 FROM processes WHERE task=? AND pid=? AND started_at=?', task.id, p.pid, p.startedAt));
      // 进程刚起来时登记文件可能还没写好，等它一会儿再说认不准
      for (let i = 0; i < 10 && processes.length && !recorded(); i++) { await sleep(100); this.#collect(task.id); }
      if (!identity || identity.labels?.task !== task.id || identity.provider !== task.account ||
          !identity.cwd || norm(identity.cwd) !== norm(task.cwd) ||
          (run.session && identity.persistence?.sessionId && run.session !== identity.persistence.sessionId) ||
          (processes.length && !recorded())) {
        this.#doubt(run, identity ? '认不准现在的会话或进程是不是原来那个' : '底座里查不到这个会话');
        this.#alert('identity', `任务「${task.name}」（${task.id.slice(0, 8)}）认不准现在的会话或进程是不是原来那个，这一轮先不动，待核对`);
        return;
      }
      if (run.terminal) this.#terminal.set(task.id, JSON.parse(run.terminal));
      let seq = run.seq ?? 0;
      for (;;) {
        const rows = await this.engine.events(task.agent_id, seq);
        for (const row of rows) {
          seq = row.seq;
          if (row.generation === run.generation) this.#onStream(task.agent_id, { ...JSON.parse(row.event), seq });
        }
        if (rows.length < 100) break;
      }
      if (seq) await this.engine.call('ack', task.agent_id, seq);
      const snap = await this.engine.snapshot(task.agent_id);
      if (!snap || (snap.labels?.task && snap.labels.task !== task.id) || (snap.provider && snap.provider !== task.account) ||
          (snap.cwd && norm(snap.cwd) !== norm(task.cwd)) ||
          (run.session && snap.persistence?.sessionId && run.session !== snap.persistence.sessionId)) {
        this.#doubt(run, snap ? '认不准现在的会话是不是原来那个' : '底座里查不到这个会话');
        return;
      }
      this.store.run("UPDATE runs SET phase='sent' WHERE id=?", run.id);
      if (Array.isArray(snap.pendingPermissions) && (snap.activeTurn || snap.status === 'running'))
        for (const req of this.store.pendingPermissions(task.id))
          if (!snap.pendingPermissions.some(q => q.id === req.id)) this.#resolved(task, req.id);
      await this.#reconcile(task, run, true);
      if (this.#terminal.has(task.id)) await this.#lock(task.id, () => this.#settle(task));
      report.push({ task: task.id, state: 'attached' });
      return;
    }
    const left = await this.engine.host.taskProcesses(task.id);
    const procs = this.store.all('SELECT pid,started_at startedAt FROM processes WHERE task=?', task.id);
    const alive = procs.length ? await this.engine.host.alive(procs) : [];
    if (left.length || alive.some(Boolean)) {
      this.#doubt(run, '底座换过了，旧进程却还活着');
      report.push({ task: task.id, state: 'alive' }); return;
    }
    const snap = await this.engine.snapshot(task.agent_id).catch(() => null);
    if (snap?.persistence?.sessionId) this.#session(task, snap.persistence.sessionId);
    const why = run.started_at < boot ? '电脑重启' : '底座换代', text = await this.#lastText(task).catch(() => '');
    // 后台留下「空闲」说明那一轮其实收了尾、只是没来得及记；「关闭」就是半路断的
    const finished = snap?.status === 'idle' && !!text;
    this.#finish(task, run, { reason: finished ? 'unclear' : 'crashed', text, detail: finished ? `${why}时刚好收尾，没记上结论，请看结果判断` : `${why}，跑到一半断了` });
    report.push({ task: task.id, state: finished ? 'unclear' : 'crashed' });
  }

  // 重启后补开、补发时底座明确没收：那一轮等于没开。带着话的要告诉主窗
  #denied(task, run, why) {
    const m = run.message_id ? this.store.all("SELECT * FROM messages WHERE task=? AND state='pending'", task.id).find((x) => this.#sentAs(x) === run.message_id) : null;
    this.#unstart(task, run, why);
    if (m) this.#notSent(m, brief(why, 300));
    else if (run.message_id && this.store.lastRun(task.id)?.end_reason !== 'line') this.#amend(task, this.store.lastRun(task.id), `自动再续没续成：${brief(why, 300)}。会话还在，好了以后用 resume 接着做`);
  }

  // ---- 接管 ----
  async takeover({ task: id }) {
    const task = this.#task(id); this.#up();
    if (this.store.takenOver(task.id)) throw new Rejected('TAKEN', '已经接管过了');
    if (this.store.openRun(task.id) || reviewWaiting(stateOf(task))) await this.stopTask({ task: task.id, why: '要接管到终端' });
    return this.#lock(task.id, async () => {
      const sessionId = this.store.session(task.id);
      if (!sessionId || this.store.openRun(task.id)) throw new Rejected('SESSION', sessionId ? '任务又跑起来了，再试一次' : '这个任务没有会话可接管');
      clearTimeout(this.#release.get(task.id));
      if ((await this.#killAll(task.id)).length) throw new Rejected('ALIVE', '后台进程没停干净，不能接管');
      const a = adapters[task.client], command = this.accounts.registry().accounts.find((x) => x.id === task.account).command;
      const args = a.takeover({ ...task, sessionId });
      this.store.tx(() => {
        this.store.run('UPDATE runs SET retry_at=NULL WHERE task=?', task.id);
        if (this.store.lineWaiting(task.id)) this.store.event(task.id, 'cancelled', { why: '接管到终端' });
        this.store.event(task.id, 'takeover', { sessionId });
      });
      return { task: task.id, stopped: true, client: task.client, account: task.account, sessionId, cwd: task.cwd, command, args,
        line: [command, ...args].map((x) => /[\s"]/.test(x) ? `"${x}"` : x).join(' '), model: task.model, notes: a.notes };
    });
  }
  // 终端那边关了以后才放回来。还有进程开着这个会话就不放。
  async releaseTakeover({ task: id }) {
    const task = this.#task(id); this.#up();
    if (!this.store.takenOver(task.id)) throw new Rejected('TAKEN', '这个任务没有被接管');
    const held = await this.sessionHolders(this.store.session(task.id), task.id);
    if (held.length) throw new Rejected('HELD', `终端里还开着（进程 ${held.join('、')}）`);
    this.store.event(task.id, 'takeover-released', {});
    return this.view(task);
  }

  // ---- 查询 ----
  view(t) {
    const task = this.store.task(t.id), last = this.store.lastRun(task.id), waits = this.store.lineWaiting(task.id);
    const status = statusOf(this.store, task, { ...this.#statusOpts(), waitingFor: last && !waits ? null : this.blocker(task)?.name ?? null });
    if (status.code === 'queued' && this.store.held().has(task.account)) status.held = `账号 ${task.account} 暂停派活，恢复后自动开跑`;
    else if (status.code === 'queued' && this.#registryWait()) status.held = '账号总登记读坏了，修好自动接着做';
    else if (status.code === 'queued' && this.#blocked.has(task.account)) status.held = this.#bad ? `在等${this.#baseStale()}` : `${this.#baseStale()}，换好后自动开跑`;
    const joining = status.code === 'queued' ? this.#merging(task.id) : null;
    if (joining) status.held = `在核对有没有并进「${this.store.task(joining.task).name}」，那一轮结束就有结论`;
    if (status.code === 'queued' && !status.held && !status.waitingFor && !waits && !last) {
      const seat = this.#seatHold(task);
      if (seat) { status.label = seat.label; status.held = seat.wait; }
    }
    if (status.code === 'queued' && !status.held && !status.waitingFor && !waits && this.#reloadDraining()) {
      status.label = '底座排空换代中';
      status.held = `账号配置变动待更新底座（${this.#reloadAccounts.join('、')}），等当前在跑任务结束换好后自动开跑`;
    }
    if (status.code === 'queued' && !status.held && !status.waitingFor && !waits && this.#lowMemory) {
      status.label = '在等内存';
      status.held = `可用内存 ${this.#lowMemory.free} MB，低于 ${this.#lowMemory.limit} MB 门槛，恢复后自动开跑`;
    }
    return { ...this.#reviewView(task), id: task.id, name: task.name, parent: task.parent, parentName: task.parent_name, parentClient: task.parent_client, category: task.category, client: task.client, account: task.account, model: task.model, effort: task.effort, difficulty: task.difficulty, cwd: task.cwd, devices: devicesOf(task), handoffs: this.store.handoffs(task.id),
      status, sessionId: this.store.session(task.id), runs: last?.n ?? 0, createdAt: task.created_at,
      unread: this.store.get('SELECT COUNT(*) n FROM inbox WHERE task=? AND read_at IS NULL', task.id).n };
  }
  list({ parent, status, limit = 100 } = {}) {
    return this.store.all('SELECT * FROM tasks WHERE (? IS NULL OR parent=?) ORDER BY created_at DESC,rowid DESC LIMIT ?', parent ?? null, parent ?? null, limit).map((t) => this.view(t)).filter((v) => !status || v.status.code === status);
  }
  detail({ task: id }) {
    const t = this.#task(id), a = adapters[t.client], view = this.view(t);
    const notice = view.status.background?.notice;
    const backgroundNotice = notice && this.store.get("SELECT summary FROM inbox WHERE task=? AND id=? AND kind='background'", t.id, notice);
    return { ...view, ...(backgroundNotice && { backgroundNotice: backgroundNotice.summary }), prompt: t.prompt, paths: JSON.parse(t.paths), chosenBy: t.chosen_by, reason: t.reason, userQuote: t.user_quote, pickHow: t.pick_how, retryOf: t.retry_of, route: t.route, realTested: a.realTested, tiers: a.tiers,
      runList: this.store.all('SELECT n,started_at startedAt,ended_at endedAt,end_reason reason,detail FROM runs WHERE task=? ORDER BY n', t.id).map((r) => ({ ...r, reasonLabel: REASON[r.reason] ?? null })),
      messages: this.store.all('SELECT text,wanted,effective,at,state,detail FROM messages WHERE task=? ORDER BY id', t.id),
      permissions: this.store.pendingPermissions(t.id).map((p) => ({ id: p.id, kind: p.kind, title: p.title, at: p.at, detail: JSON.parse(p.detail) })),
      refusals: this.refusals().filter((r) => r.task === t.id), processes: this.store.all('SELECT pid,started_at startedAt,role,image FROM processes WHERE task=? ORDER BY at', t.id) };
  }
  // ack 填主窗编号：取结果的同时签收这个任务的消息
  result({ task: id, ack }) {
    const t = this.#task(id), run = this.store.lastRun(t.id);
    const r = run?.end_reason === 'line' || (reviewWaiting(stateOf(t)) && run?.ended_at) ? null : run;
    if (ack && r?.ended_at && t.parent === ack) this.store.run('UPDATE inbox SET read_at=? WHERE task=? AND read_at IS NULL', this.now(), t.id);
    return { ...this.#reviewView(t), task: t.id, name: t.name, status: statusOf(this.store, t, this.#statusOpts()), reason: r?.end_reason ?? null, reasonLabel: REASON[r?.end_reason] ?? null, text: r?.result ?? null, detail: run?.detail ?? null, endedAt: r?.ended_at ?? null, renewals: this.#renewals(t.id) };
  }
  // 中途换过的会话：是只换会话，还是换了号、从哪个换到哪个
  #renewals(id) {
    return this.store.all("SELECT data FROM events WHERE task=? AND kind='continued' ORDER BY seq", id).map(({ data }) => {
      const e = JSON.parse(data);
      return `第 ${e.n} 轮后${e.to ? `换号：${e.from} → ${e.to}` : `换会话${e.account ? `（账号没变：${e.account}）` : ''}`}`;
    });
  }
  // 用过的会话，旧的在前。续接没成、退回去的不重复算
  #agents(t) { return [...new Set([...this.store.all("SELECT data FROM events WHERE task=? AND kind='continued' ORDER BY seq", t.id).map((r) => JSON.parse(r.data).agent), t.agent_id])]; }
  // segment：续接过的任务，第几个会话的过程，从 1 数；不写就是现在这个
  async process({ task: id, limit = 50, before, segment }) {
    const t = this.#task(id); this.#up();
    const agents = this.#agents(t);
    const agent = segment ? agents[segment - 1] : t.agent_id;
    if (!agent) throw new Rejected('SEGMENT', `这个任务一共 ${agents.length} 个会话`);
    const r = await this.engine.timeline(agent, { ...(before ? { direction: 'before', cursor: before } : { direction: 'tail' }), limit, projection: 'projected' });
    return { task: t.id, hasOlder: r.hasOlder, cursor: r.startCursor, entries: r.entries.map((e) => ({ at: e.timestamp, ...e.item })) };
  }

  // ---- 收件箱和归属 ----
  inbox({ parent, all = false, forUser = false } = {}) {
    return this.store.all(`SELECT i.id,i.task,t.name,t.parent,i.kind,i.summary,i.at,i.read_at readAt,i.for_user forUser FROM inbox i JOIN tasks t ON t.id=i.task
      WHERE (? IS NULL OR t.parent=?) AND (? OR i.read_at IS NULL) AND (? OR i.for_user=1) ORDER BY i.id`, parent ?? null, parent ?? null, Number(all), Number(!forUser));
  }
  ack({ ids, parent }) {
    let acked = 0;
    for (const id of ids) acked += Number(this.store.run('UPDATE inbox SET read_at=? WHERE id=? AND read_at IS NULL AND task IN (SELECT id FROM tasks WHERE ? IS NULL OR parent=?)', this.now(), id, parent ?? null, parent ?? null).changes);
    return { acked };
  }
  // 必须用户定的，标给用户，中控台「待处理」读它
  escalate({ id, by }) {
    const t = this.store.get('SELECT t.* FROM inbox i JOIN tasks t ON t.id=i.task WHERE i.id=?', id);
    if (t) this.#own(t, by);
    if (!this.store.run('UPDATE inbox SET for_user=1 WHERE id=?', id).changes) throw new Rejected('INBOX', '没有这条消息');
    this.store.event(null, 'escalated', { id }); this.outbox.sweep();
    return { id, forUser: true };
  }
  // told：送消息时才发现已续窗、新窗已经收到了，就不再叫一遍
  transfer({ from, task, to, toName = null, toClient = null, told = false }) {
    need(to, '新主窗会话编号'); toClient ??= this.#clientOf(to);
    const rows = task ? [this.#task(task)] : this.store.all('SELECT * FROM tasks WHERE parent=?', need(from, '原主窗会话编号'));
    this.store.tx(() => { for (const t of rows) { this.store.run('UPDATE tasks SET parent=?,parent_name=?,parent_client=COALESCE(?,parent_client) WHERE id=?', to, toName, toClient, t.id); if (!told) this.store.run("UPDATE inbox SET notified=NULL,next_at=NULL WHERE task=? AND read_at IS NULL AND COALESCE(notified,'')!='self'", t.id); this.store.event(t.id, 'transferred', { from: t.parent, to }); } });
    this.outbox.poke(to);
    return { moved: rows.length, unread: this.inbox({ parent: to }).length };
  }

  // ---- 拒绝记录 ----
  refusalStats(q = {}) { return this.store.refusalStats(q, this.#categoryFilter(q.category)); }
  refusals({ client, model, category } = {}) {
    const matches = this.#categoryFilter(category);
    return this.store.all('SELECT * FROM refusals WHERE (? IS NULL OR client=?) AND (? IS NULL OR model=?) ORDER BY at DESC,id DESC', client ?? null, client ?? null, model ?? null, model ?? null)
      .filter((r) => !matches || matches(r.category)).map((r) => ({ ...r, tags: JSON.parse(r.tags) }));
  }
  // 子窗没按格式报的，主窗核对后补记；externalId 给旧系统导入用，重复导入不重记
  addRefusal({ task: id, scope = 'whole', part = null, reason, tags = [], client, model, account = null, category, at, route = null, promptAdded = null, doneBy = null, externalId = null, origin = null, by }) {
    const t = id ? this.#task(id) : null; if (t) this.#own(t, by);
    if (!['whole', 'partial'].includes(scope)) throw new Rejected('REFUSAL', '范围只能是 whole（整项）或 partial（部分）');
    if (externalId && this.store.get('SELECT 1 FROM refusals WHERE external_id=?', externalId)) return { duplicate: true };
    const row = this.store.insert('refusals', { task: t?.id ?? null, at: at ?? this.now(), client: need(t?.client ?? client, ' AI'), model: need(t?.model ?? model, '模型'), account: t?.account ?? account, category: need(t?.category ?? category, '任务类别'),
      tags: JSON.stringify(tags), scope, part, reason: need(reason, '拒绝理由原文'), done_by: doneBy, route: t?.route ?? route, prompt_added: promptAdded, source: t ? 'manual' : 'imported', external_id: externalId, origin });
    return { id: row, duplicate: false };
  }
  // 旧系统导出的整批导入。重复的跳过，坏的逐条列出来，不耽误别的
  importRefusals({ rows }) {
    if (!Array.isArray(rows)) throw new Rejected('REFUSAL', '要一个数组');
    const out = { added: 0, duplicate: 0, bad: [] };
    for (const [index, r] of rows.entries()) {
      try {
        const at = typeof r.at === 'number' ? r.at : Date.parse(r.at), client = need(r.client, ' AI'), scope = { 整项: 'whole', 部分: 'partial' }[r.scope] ?? r.scope;
        if (!Number.isFinite(at)) throw new Error('时间读不懂'); need(r.externalId, '去重编号');
        const tags = [...new Set([...(r.tags ?? []), ...(at >= (adapters[client]?.relayedSince ?? Infinity) ? [MAYBE_PROMPTED] : [])])];
        const { duplicate } = this.addRefusal({ ...r, task: undefined, client, scope, at, tags }); out[duplicate ? 'duplicate' : 'added']++;
      } catch (e) { out.bad.push({ index, externalId: r?.externalId ?? null, reason: e.message }); }
    }
    if (out.added || out.bad.length) this.store.event(null, 'refusals-imported', { ...out, bad: out.bad.length });
    return out;
  }
  // 旧系统派过的活，只为了算清派了多少次。重复的跳过
  importOldTasks({ rows }) {
    if (!Array.isArray(rows)) throw new Rejected('REFUSAL', '要一个数组');
    let added = 0;
    this.store.tx(() => { for (const r of rows) added += this.store.run('INSERT OR IGNORE INTO old_tasks(external_id,at,client,model,category,name,session_id) VALUES(?,?,?,?,?,?,?)', need(r.externalId, '去重编号'), r.at, need(r.client, ' AI'), need(r.model, '模型'), need(r.category, '任务类别'), r.name ?? null, r.session ?? null).changes; });
    return { added, duplicate: rows.length - added };
  }
  // 普通窗口里被官方直接拦下的，每小时自动补记。派出去的活另有记录，不重复算
  async scanBlocks() {
    const at = this.now(), before = this.store.get("SELECT MAX(at) at FROM events WHERE kind='blocks-scanned'")?.at ?? 0;
    const rows = await new Promise((ok, no) => execFile(process.execPath, ['--no-warnings', SCAN, String(Math.max(0, before - 600_000))], { windowsHide: true, timeout: 180_000, maxBuffer: 1 << 26 }, (e, out) => { if (e) return no(e); try { ok(JSON.parse(out)); } catch (x) { no(x); } }));
    if (this.#closing) return null;
    const known = (id) => this.store.get('SELECT 1 FROM sessions WHERE session_id=? UNION SELECT 1 FROM old_tasks WHERE session_id=?', id, id);
    const r = this.importRefusals({ rows: rows.filter((x) => !known(x.session)) });
    this.store.run('INSERT INTO events(task,at,kind,data) VALUES(NULL,?,?,?)', at, 'blocks-scanned', JSON.stringify({ added: r.added }));
    return r;
  }
  // 验收时写标签、谁做成了、有没有加提示词；误判的写明理由作废，不删
  updateRefusal({ id, tags, doneBy, promptAdded, part, voidReason, by }) {
    const owner = this.store.get('SELECT t.* FROM refusals r JOIN tasks t ON t.id=r.task WHERE r.id=?', id); if (owner) this.#own(owner, by);
    const set = Object.entries({ tags: tags && JSON.stringify(tags), done_by: doneBy, prompt_added: promptAdded === undefined ? undefined : Number(promptAdded), part, void_reason: voidReason }).filter(([, v]) => v !== undefined);
    if (!set.length) throw new Rejected('REFUSAL', '没有要改的内容');
    if (!this.store.run(`UPDATE refusals SET ${set.map(([k]) => k + '=?').join(',')} WHERE id=?`, ...set.map(([, v]) => v), id).changes) throw new Rejected('REFUSAL', '没有这条拒绝记录');
    return this.refusals().find((r) => r.id === id);
  }

  // ---- 验收结论 ----
  outcomeStats(q = {}) { return outcomeStats(this.store, q, this.#categoryFilter(q.category)); }
  outcomes(q = {}) { return outcomeList(this.store, q.task ? { ...q, task: this.#task(q.task).id } : q, this.#categoryFilter(q.category)); }
  #saveOutcome(task, row) {
    const seq = this.store.event(task, 'outcome', { verdict: row.verdict ?? null, cause: row.cause ?? null, source: row.source, voidReason: row.void_reason ?? null });
    const full = { verdict: null, cause: null, detail: null, done_client: null, done_model: null, done_effort: null, evidence: null, void_reason: null, ...row, task, at: this.now(), seq };
    const keys = Object.keys(full);
    this.store.run(`INSERT OR REPLACE INTO outcomes(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`, ...keys.map((k) => full[k] ?? null));
  }
  // 补记、更正、作废同一个入口。只给 cause 时改最近一次返工的原因，最后算返工还是没做成照事实走
  setOutcome({ task: id, verdict, cause, detail, doneBy, voidReason, by }) {
    const t = this.#task(id); this.#own(t, by);
    const f = outcomeFacts(this.store), row = f.records.get(t.id), done = doneBy ? { done_client: doneBy.client ?? null, done_model: need(doneBy.model, '做成它的模型'), done_effort: doneBy.effort ?? null } : {};
    if (!f.runs.has(t.id)) throw new Rejected('OUTCOME', '这个任务没开跑过，不计结论');
    if (f.refused.get(t.id)?.whole) throw new Rejected('OUTCOME', '这个任务是整项拒绝，只进拒绝统计；误判就先用 refusal 作废');
    if (verdict && !Object.hasOwn(VERDICTS, verdict)) throw new Rejected('OUTCOME', `结论只能是 ${Object.keys(VERDICTS).join('、')}`);
    if (cause && !WHYS.includes(cause)) throw new Rejected('OUTCOME', `原因只能是 ${WHYS.join('、')}`);
    if (verdict && cause === 'none' && verdict !== 'first_pass') throw new Rejected('OUTCOME', '没一次做成要写原因，不能是 none');
    detail = detail?.trim() || undefined;
    this.store.tx(() => {
      if (voidReason !== undefined) return this.#saveOutcome(t.id, { ...row, source: 'confirmed', void_reason: need(voidReason, '作废理由') });
      if (verdict) return this.#saveOutcome(t.id, { verdict, cause: verdict === 'first_pass' ? null : cause ?? 'unspecified', detail, ...done, source: 'confirmed' });
      const reworks = reworksOf(f, t);
      // 记过结论而且之后没再返工的，直接改那条
      if (row?.verdict && !row.void_reason && !reworks.some((r) => r.seq > row.seq)) {
        if (cause && (row.verdict === 'first_pass' || cause === 'none')) throw new Rejected('OUTCOME', '改结论要写 verdict');
        if (!cause && !detail && !doneBy) throw new Rejected('OUTCOME', '没有要改的内容');
        return this.#saveOutcome(t.id, { ...row, ...done, ...(cause ? { cause } : {}), ...(detail ? { detail } : {}), source: 'confirmed' });
      }
      const last = reworks.at(-1);
      if (!cause || !last) throw new Rejected('OUTCOME', '这个任务没有返过工，要写 verdict（first_pass、reworked、failed）');
      this.store.event(t.id, 'rework-why', { ref: last.ref, why: cause, detail: detail ?? last.detail });
    });
    return outcomeList(this.store, { task: t.id, pending: true })[0];
  }
  // 旧记录推断出来的结论整批导入。主窗确认过的不覆盖，重复执行不重写
  importOutcomes({ rows, plan = false }) {
    if (!Array.isArray(rows)) throw new Rejected('OUTCOME', '要一个数组');
    const f = outcomeFacts(this.store), writes = new Map(), out = { added: 0, updated: 0, duplicate: 0, kept: 0, bad: [] };
    for (const [index, r] of rows.entries()) {
      try {
        const t = f.byId.get(need(r.task, '任务编号'));
        if (!t) throw new Error('没有这个任务');
        if (!f.runs.has(t.id)) throw new Error('任务没开跑过，不计结论');
        if (f.refused.get(t.id)?.whole) throw new Error('整项拒绝的任务只进拒绝统计');
        if (!Object.hasOwn(VERDICTS, r.verdict)) throw new Error('结论读不懂：' + r.verdict);
        const cause = r.verdict === 'first_pass' ? null : r.cause ?? 'unspecified';
        if (cause && !Object.hasOwn(CAUSES, cause)) throw new Error('原因读不懂：' + cause);
        const row = { verdict: r.verdict, cause, detail: r.detail || null, done_client: r.done_by?.client || null, done_model: r.done_by?.model || null, done_effort: r.done_by?.effort || null, source: 'inferred', evidence: r.evidence || null };
        const old = writes.get(t.id) ?? f.records.get(t.id);
        if (old?.source === 'confirmed' || reworksOf(f, t).some((x) => x.why)) { out.kept++; continue; }
        if (old && Object.entries(row).every(([k, v]) => (old[k] ?? null) === v)) { out.duplicate++; continue; }
        out[old ? 'updated' : 'added']++; writes.set(t.id, row);
      } catch (e) { out.bad.push({ index, task: r?.task ?? null, reason: e.message }); }
    }
    let backup = null;
    if (!plan && writes.size) {
      backup = this.store.backup('outcome-import');
      this.store.tx(() => { for (const [task, row] of writes) this.#saveOutcome(task, row); });
      this.store.event(null, 'outcomes-imported', { added: out.added, updated: out.updated, bad: out.bad.length });
    }
    return { ...out, plan: !!plan, backup };
  }

  // ---- 导出、认进程 ----
  async export({ task: id, process: withProcess = false }) {
    const t = this.#task(id), detail = this.detail({ task: t.id }), steps = [];
    if (withProcess) for (let segment = 1; segment <= this.#agents(t).length; segment++) {
      for (let before, i = 0; i < 50; i++) { const p = await this.process({ task: t.id, limit: 200, before, segment }); (steps[segment - 1] ??= []).unshift(...p.entries); if (!p.hasOlder) break; before = p.cursor; }
    }
    return { task: t.id, name: t.name, markdown: toMarkdown(this.store, detail, steps) };
  }
  // 这个进程在不在某个后台任务里面。有的客户端不把环境变量传给 MCP，靠这个认
  async whose({ pid }) {
    this.#up();
    const recent = this.store.all('SELECT DISTINCT task id FROM runs WHERE ended_at IS NULL OR ended_at>?', this.now() - this.settings.releaseMinutes * 60_000 - 600_000);
    for (const { id } of recent) if ((await this.engine.host.taskProcesses(id)).some((p) => p.pid === pid)) return { task: id, name: this.store.task(id)?.name ?? null };
    return { task: null };
  }

  // ---- 暂停派活、健康 ----
  // auto：调度自己停的（账号可能坏了）。排队的任务不等它，照旧退回主窗
  pause({ account, reason, auto = false }) {
    if (!this.accounts.registry().accounts.some((a) => a.id === account)) throw new Rejected('ACCOUNT', '没有这个账号：' + account);
    this.store.run('INSERT OR REPLACE INTO pauses(account,reason,at,auto) VALUES(?,?,?,?)', account, need(reason, '理由'), this.now(), Number(auto === true));
    this.store.event(null, 'paused', { account, reason }); this.log(`暂停派活 ${account}：${reason}`);
    return { account, paused: true, reason };
  }
  unpause({ account }) {
    const changed = this.store.run('DELETE FROM pauses WHERE account=?', account).changes > 0;
    this.store.event(null, 'unpaused', { account });
    this.pump();
    return { account, paused: false, changed };
  }
  autoRestart({ enabled } = {}) {
    if (typeof enabled !== 'boolean') throw new Rejected('MISSING', '写明开还是关');
    return { autoRestart: autoRestart(this.settings, enabled) };
  }
  /** 用户在中控台点了「知道了」：这一次断线不再提醒，下次再出意外才重新出现。 */
  dismissAlert({ kind } = {}) {
    if (kind !== 'restarted') throw new Rejected('MISSING', '只有「调度断过」这条可以关掉');
    return { ok: true, ...dismissLast(this.settings) };
  }
  // ok 只说执行后台在不在；alerts 不为空就是有事要人看
  // 逐个账号：现在能不能派、为什么不能、名下在跑和排队几个
  #accountHealth() {
    const running = this.store.openRuns().map((r) => this.store.task(r.task).account), queued = this.store.queued().map((t) => t.account), count = (list, id) => list.filter((x) => x === id).length;
    return this.options().map((o) => ({ account: o.account, client: o.client, label: o.label, permission: o.permission, available: o.available, reason: o.blocked, quota: quotaLine(o.quota, this.now()) || null, notes: Object.values(o.hint), running: count(running, o.account), queued: count(queued, o.account) }));
  }
  // byAccount 才逐个账号算：要读额度和型号清单，定时来问的用不着
  health({ byAccount = false } = {}) {
    let accounts = []; try { accounts = this.accounts.usable().map((a) => a.id); } catch (e) { this.accounts.registryProblem = e.message; }
    for (const [k, a] of this.#alerts) if (a.kind === 'error' && this.now() - a.at > 86_400_000) this.#alerts.delete(k);
    const now = this.now(), g = readState(this.settings), one = (kind, message) => message ? [{ kind, message, count: 1, at: now }] : [];
    const alerts = [...this.#alerts.values(), ...this.#reminderAlerts(), ...one('registry', this.accounts.registryProblem), ...one('quota', this.accounts.quotaProblem()),
      ...this.#boardAlerts(), ...restartAlert(g, now)];
    return { ok: !!this.engine?.up, backend: this.engine?.up ? 'up' : 'down', pid: process.pid, alerts, guard: { pid: this.guarded ? process.ppid : null, attached: this.guarded, autoRestart: autoRestart(this.settings), restarts: g.restarts.length, last: g.last },
      runtime: this.engine?.up ? { pid: this.engine.pid, generation: this.engine.generation, worker: this.engine.host.started.child } : null,
      unverified: this.store.openRuns().filter(r => !this.#ready || r.phase === 'unknown' || r.unverified_at).length,
      memoryWait: this.#lowMemory,
      pendingReload: this.#reloadSince ? { accounts: [...this.#reloadAccounts], since: this.#reloadSince, draining: this.#reloadDraining() } : null,
      paseo: this.engine?.version ?? null, plugins: this.engine?.plugins ?? [], accounts, running: this.store.openRuns().length, queued: this.store.queued().length, paused: this.store.paused(), ...(byAccount ? { byAccount: this.#accountHealth() } : {}) };
  }
}
