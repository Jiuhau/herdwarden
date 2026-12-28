// 派活页：谁说了算、AI 被告知什么、程序把什么关、实际挑了谁。
// 提示词直接读 AI 自己读的那几个文件，页面不会和它们走样。能不能派、为什么、要注意什么都用管家名单给的（src/selection.mjs），这里不另外判断；页面上讲规则的几句话要跟着它改。
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { brandRank, field, isObject, loadRegistry, run, UserError } from './util.mjs';
import { SchedulerError } from './tasks.mjs';
import { sharedFile } from './settings.mjs';
import { agentOf } from '../../src/agents/index.mjs';

const RULES_ABOUT = /派活|拒绝|点名/;
const RECENT = 20;
const REFUSED = 200;
const UNDONE = 500;
const DISPATCH = { auto: '自动', named: '点名才用', off: '停用' };
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

// 只是档位从低到高的叫法，拿去逐个问管家让不让用
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const span = (fits) => {
  const from = EFFORTS.indexOf(fits[0]), joined = fits.every((e, i) => e === EFFORTS[from + i]);
  if (joined && fits.length === EFFORTS.length) return '任何档位';
  if (joined && fits.at(-1) === EFFORTS.at(-1)) return `${fits[0]} 以上`;
  return joined && !from ? `不高于 ${fits.at(-1)}` : fits.join('、');
};

/** 页面上讲难度的那张表。能不能用逐个问管家的 src/difficulty.mjs，说法也从那里取，这里不另存一份规则。 */
export function difficultyRules({ DIFFICULTIES, GRADES, DIFFICULTY_HELP, MISFIT_PLAIN, fittingEfforts, misfit }) {
  const of = (grade) => ({ grade, listed: true });
  const levels = Object.entries(DIFFICULTIES).map(([key, name]) => ({ name,
    what: new RegExp(`${key} ${name}：([^；。]+)`).exec(DIFFICULTY_HELP)?.[1] ?? '',
    allowed: Object.entries(GRADES).flatMap(([grade, label]) => {
      const fits = fittingEfforts(key, { grade: of(grade), efforts: EFFORTS });
      return fits ? [`${label}档型号，${span(fits)}`] : [];
    }) }));
  // 型号缺档位时的两条放宽，管家真这么判才写
  const lets = (difficulty, grade, efforts, effort) => misfit(difficulty, { grade: of(grade), efforts, effort }) === null;
  const notes = [
    ...(!lets('normal', 'daily', EFFORTS, 'low') && lets('normal', 'daily', ['low', 'high', 'max'], 'low') ? ['型号没有起步那一档的，比它低的最近一档也算够（比如只有 low、high、max 的日常型号，普通的活可以用 low）。'] : []),
    ...(!lets('easy', 'fast', EFFORTS, 'high') && lets('easy', 'fast', ['high'], 'high') ? ['简单的活碰上只有高档位的型号，只看型号属于哪一档。'] : []),
  ];
  return { levels, notes, refused: DIFFICULTY_HELP.split('。').at(-1), override: MISFIT_PLAIN ?? '' };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 某个二级标题下面的正文。 */
export function section(text, title) {
  const found = new RegExp(`^## ${escapeRe(title)}[^\\n]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm').exec(text);
  return found ? found[1].trim() : '';
}
/** Markdown 变成可读的文字：链接留字，强调记号去掉。 */
export const plain = (text) => text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, '');

export class Dispatch {
  constructor(settings, tasks) {
    this.settings = settings;
    this.tasks = tasks;
    this.tool = { stamp: null, text: '' };
    this.changing = false;
  }

  read(file) {
    if (!file) return '';
    try { return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)).replace(/\r\n/g, '\n'); } catch { return ''; }
  }

  /** 派活工具自己对 AI 说的话。另起进程去读，改过文件就重读。 */
  async toolText() {
    let stamp;
    try { stamp = fs.statSync(this.settings.schedulerMcp).mtimeMs; } catch { return ''; }
    if (this.tool.stamp !== stamp) {
      const code = `import(${JSON.stringify(pathToFileURL(this.settings.schedulerMcp).href)}).then(m=>console.log(JSON.stringify([m.INSTRUCTIONS,m.TOOLS.filter(t=>['options','dispatch'].includes(t.name))])))`;
      try {
        const done = await run(process.execPath, ['--no-warnings', '-e', code], { timeout: 15_000 });
        const [intro, tools] = JSON.parse(done.stdout);
        const lines = [intro || ''];
        for (const tool of tools) {
          lines.push('', `【${tool.name}】${tool.description}`);
          for (const [name, p] of Object.entries(tool.inputSchema.properties)) if (p.description) lines.push(`- ${name}：${p.description}`);
        }
        this.tool = { stamp, text: lines.join('\n').trim() };
      } catch { return ''; }
    }
    return this.tool.text;
  }

  async prompts() {
    const { rules, guide, rulesSection, skillSections, schedulerMcp } = this.settings;
    const bullets = section(this.read(rules), rulesSection).split('\n').filter((b) => b.startsWith('- ') && RULES_ABOUT.test(b.slice(0, 40)));
    const skill = this.read(guide);
    const shown = (file) => (file ? path.resolve(file) : '');
    const rows = [
      { id: 'rules', title: '总规则里关于派活的几条', when: '每个 AI 每次开窗都会读', path: shown(rules), text: plain(bullets.join('\n\n')) },
      { id: 'skill', title: '派活操作指南：什么活该派、怎么选模型和档位、拒绝了怎么办', when: 'AI 准备派活时读', path: shown(guide),
        text: plain(skillSections.filter((t) => section(skill, t)).map((t) => `【${t}】\n${section(skill, t)}`).join('\n\n')) },
      { id: 'tool', title: '派活工具自己带的说明', when: '随工具自动带给 AI', path: shown(schedulerMcp), text: await this.toolText() },
    ];
    return rows.map((r) => ({ ...r, error: r.text ? '' : '这一份现在读不到' }));
  }

  async recent() {
    const rows = [];
    for (const task of await this.tasks.call('list', { limit: RECENT })) {
      const detail = await this.tasks.call('show', { task: task.id });
      rows.push({ id: task.id, at: task.createdAt, name: field(task.name, 120), parent: field(task.parentName, 120),
        client: task.client, account: task.account, model: task.model, effort: task.effort ?? null, category: task.category,
        byUser: detail.chosenBy === 'user', quote: field(detail.userQuote, 300), reason: field(detail.reason, 400),
        how: field(detail.pickHow, 200), status: task.status.code, statusText: task.status.label });
    }
    return rows;
  }

  /** 活干成什么样。单独失败：旧调度没有这两个操作时，别的照常显示。 */
  async outcomes() {
    try {
      const stats = await this.tasks.call('outcome-stats', {});
      const byDifficulty = await this.tasks.call('outcome-stats', { byDifficulty: true });
      // 展开看的逐条：能力不够的，加上返过工的（什么原因都列）；返过工、还没结论的也列
      const entries = await this.tasks.call('outcomes', { pending: true });
      const items = entries.filter((r) => r.state !== 'void' && (r.cause === 'ability' || r.reworks?.length)).slice(0, UNDONE).map((r) => ({
        at: r.createdAt ?? null, name: field(r.name, 120), client: r.client, model: r.model, effort: r.effort ?? null,
        category: r.category, difficulty: r.difficulty ?? null, source: r.source ?? null, sourceLabel: field(r.sourceLabel, 20), verdictLabel: field(r.verdictLabel, 20),
        cause: r.cause ?? null, causeLabel: field(r.causeLabel, 20), detail: field(r.detail, 400),
        doneBy: r.doneBy ? Object.fromEntries(['client', 'model', 'effort'].map((k) => [k, r.doneBy[k] ?? null])) : null,
        // 旧调度不给每一轮，这个字段就不带，页面照原来的样子显示
        ...(Array.isArray(r.reworks) ? { reworks: r.reworks.map((w) => ({ at: w.at ?? null, cause: w.cause ?? null, causeLabel: field(w.causeLabel, 20), detail: field(w.detail, 400), retry: w.via === 'retry' })) } : {}),
      }));
      return { state: 'ok', error: '', stats, byDifficulty, items };
    } catch (error) {
      if (error instanceof SchedulerError) return { state: error.code === 'OP' ? 'old' : 'error', error: error.message, stats: [], items: [] };
      return { state: 'error', error: '调度程序的回复读不懂', stats: [], items: [] };
    }
  }

  accounts() {
    const registry = loadRegistry(this.settings.registry);
    return registry.accounts.filter((a) => isObject(a) && ID_RE.test(String(a.id)))
      .sort((a, b) => brandRank(a.client) - brandRank(b.client));
  }

  account(id) {
    const found = this.accounts().find((a) => a.id === id);
    if (!found) throw new UserError('登记里没有这个账号');
    return found;
  }

  rows() {
    const clients = new Map(loadRegistry(this.settings.registry).clients.filter(isObject).map((c) => [c.id, c]));
    return this.accounts().map((a) => {
      const client = clients.get(a.client) || {};
      return {
        id: a.id, client: a.client ?? null, vendor: field(client.label) || a.client, label: field(a.label) || a.id, command: field(a.command),
        dispatch: a.dispatch ?? null,
        schedule: isObject(a.schedule) ? field(a.schedule.text, 400) : '',
        lastSchedule: isObject(a.lastSchedule) ? field(a.lastSchedule.text, 400) : '',
        canOpen: Boolean(a.launcher),
        canDispatch: Boolean(client.capabilities?.dispatch) && Boolean(a.launcher),
        confirm: Boolean(a.confirmRule),
      };
    });
  }

  /** 账号行配上调度此刻给的可用情况。「添加 Agent」的名单和派活页用同一份。 */
  merged(options) {
    return this.rows().map((a) => {
      const o = options.get(a.id);
      return {
        ...(o ? this.marks(o, a) : {}),
        ...a,
        mode: o ? o.permission : null,
        available: o ? o.available : null, blocked: o ? field(o.blocked, 200) : '',
        needsConfirm: Boolean(o && o.needsCompanyConfirm),
        confirmNote: this.settings.confirmNote || '',
        quota: o ? o.quota.windows.map((w) => ({ label: w.label, left: w.remainingPercent ?? null })) : [],
        models: o ? o.models.map((m) => {
          const grade = this.settings.difficulty?.gradeText(m.grade);
          return { model: m.model, efforts: m.efforts, ...(grade ? { grade } : {}) };
        }) : [],
        ...(o?.notice ? { notice: field(o.notice, 400) } : {}),
      };
    });
  }

  /** 名单对这个号的标注。额度读数正常时页面照列百分比，读不到、太旧或不是这次读的才多给一行名单上的原话。 */
  marks(o, account = null) {
    const { canAutoPick, quotaHint, quotaLine } = this.settings.selection;
    const meta = account ? agentOf(account.client).quotaMeta : null;
    const q = meta?.kind === 'login-only' && o.quota?.state === 'unknown' && !o.quota.loginOnly &&
        (!o.quota.reason || o.quota.reason === '没有额度记录')
      ? { ...o.quota, loginOnly: true, reason: meta.noQuotaText }
      : o.quota;
    const hint = o.hint ?? quotaHint(q); // 还没重启的旧调度不带 hint，和派活工具一样现算
    const marks = Object.entries(hint).map(([key, value]) => [key, field(value, 200)]);
    return {
      ...(canAutoPick({ ...o, hint }) ? { autoPick: true } : {}),
      ...(marks.length ? { hint: Object.fromEntries(marks) } : {}),
      ...(q.state === 'unknown' || q.recent || q.stale || q.problem ? { quotaText: field(quotaLine(q), 600) } : {}),
    };
  }

  async choices() {
    let options = new Map();
    try { options = new Map((await this.tasks.call('options')).map((o) => [o.account, o])); } catch (error) {
      if (!(error instanceof SchedulerError)) throw error;
    }
    return { accounts: this.merged(options) };
  }

  async snapshot() {
    let error = '', options = new Map(), recent = [], refusals = [], refused = [];
    try {
      options = new Map((await this.tasks.call('options')).map((o) => [o.account, o]));
      refusals = await this.tasks.call('refusal-stats', {});
      recent = await this.recent();
      refused = (await this.tasks.call('refusals', {})).filter((r) => !r.void_reason).slice(0, REFUSED).map((r) => ({
        at: r.at, client: r.client, model: r.model, category: r.category, partial: r.scope === 'partial',
        inWindow: r.origin === 'window', reason: field(r.reason, 400), doneBy: field(r.done_by, 80) }));
    } catch (e) {
      if (!(e instanceof SchedulerError)) throw e;
      error = e.message;
    }
    const accounts = this.merged(options);
    const rules = this.settings.difficulty ? difficultyRules(this.settings.difficulty) : null;
    return { ok: true, error, difficulty: rules, skipOverride: this.settings.selection.SKIP_PLAIN ?? '', accounts, recent, refusals, refused,
      outcomes: await this.outcomes(), prompts: await this.prompts() };
  }

  // ---------- 改登记：只调登记自己的命令，它校验、备份、出错退回 ----------
  async registryCommand(args, input) {
    if (this.changing) throw new UserError('上一个操作还没结束，请稍等');
    this.changing = true;
    try {
      let done;
      try {
        done = await run(process.execPath, [sharedFile(this.settings.agents, this.settings.manager, 'bin/agents-registry.mjs'), ...args, '--json'],
          { timeout: 30_000, input, env: { ...process.env, PYTHONUTF8: '1' } });
      } catch (error) {
        if (error.code === 'TIMEOUT') throw new UserError('命令超时，没有拿到结果');
        throw error;
      }
      let value;
      try { value = JSON.parse(done.stdout); } catch {
        throw new UserError(field(done.stderr.trim().split(/\r?\n/).at(-1) || '', 200) || '命令没有返回可读的结果');
      }
      if (!isObject(value)) throw new UserError('命令返回的格式不对');
      if (typeof value.error === 'string') throw new UserError(field(value.error, 300));
    } finally { this.changing = false; }
  }

  async setDispatch(id, value) {
    const account = this.account(id).id;
    if (typeof value !== 'string' || !Object.hasOwn(DISPATCH, value)) throw new UserError('派活权限只能是自动、点名才用或停用');
    await this.registryCommand(['set-dispatch', account, value]);
  }

  /** 切成固定档位之前的自定义时间，登记里留在 lastSchedule。 */
  async restoreSchedule(id) {
    const account = this.account(id).id;
    const last = this.accounts().find((a) => a.id === account)?.lastSchedule;
    if (!isObject(last) || !last.rules || (Array.isArray(last.rules) && !last.rules.length)) {
      throw new UserError('这个号没有上次的自定义时间，要重新跟 AI 说');
    }
    await this.registryCommand(['set-schedule', account, '--data', JSON.stringify({ rules: last.rules, otherwise: last.otherwise ?? null })]);
  }
}
