#!/usr/bin/env node
// 调度程序命令行。除 serve / start 外都走本机接口，加 --json 输出原样结果。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { loadSettings } from './lib/settings.mjs';
import { ask, autoRestart, guard, readState } from './lib/guard.mjs';
import { quotaLine } from './lib/dispatch-policy.mjs';
import { DIFFICULTIES } from '../src/difficulty.mjs';
import { modelText, suggested } from '../src/selection.mjs';
import { SHELL } from '../window/bin/dispatch-retired.mjs';
import { agentList } from '../src/agents/index.mjs';
import { byClient, SWITCH_CLIENTS, SWITCHES, SWITCH_LABELS, switchOn } from './lib/switches.mjs';
import { call as callApi, CallError as CliError } from './lib/client.mjs';

const HELP = `用法：node scheduler/cli.mjs <命令> [参数] [--json]

后台
  start                     放到后台运行，意外退出会自动拉起
  restart [--plan]          只重启调度；--plan 仅比较启动清单，需换底座时拒绝重启
  shutdown [--force]        停掉，不会再被拉起        health     看是否正常、有没有报警
  health --by-account       逐个账号：能不能派、为什么不能、额度、在跑和排队几个；只看一个写 health 账号
  auto-restart [on|off]     看或改自动拉起开关        serve      前台运行，不带自动拉起
  auto-continue [on|off] [客户端]    上下文快满时提醒写续接、换新会话，后台任务和窗口巡查都管
  auto-resume [on|off] [客户端]      掉线或额度恢复后，自动让中断的窗口接着做
                            这两个不写客户端就四家一起改；没改过时 claude、codex、agy 开，kimi 关
  auto-switch [on|off]      额度用完时换到同一家的另一个自动号；同家有多个自动号时，先用 herdr-setup agree 同意才换
  context                   在跑的任务各用了多少上下文、提醒线在哪、提醒过没有
  relay 任务 [--simulate]  预览额度接力，加 --simulate 只允许派活时带 --relay-test 的测试任务
  context-line 任务 数字    验证用：只给这个任务现在的会话单设提醒线，换了会话就失效
  patrol [on|off]           定时巡查开着的窗口：快满提醒、中断续跑、起名
  patrol-send [on|off]      巡查真的发消息，默认开；关着只记录本来会做什么
  patrol-compare [--since 时间] [--agy-log 文件]    巡查记的「本来会提醒」和公共钩子实际提醒逐条对比
派活
  cron list | cron add --expr "0 8 * * 1-5" --name 名 --category 类别 --difficulty easy|normal|hard --cwd 绝对目录 --prompt 文字
  cron update 编号 [同新增参数] | cron enable|disable|remove|run-now 编号
  options [--category 类别] [--difficulty 难度]       可用名单：AI、账号、模型、档位、额度、拒绝记录，后面列有哪些类别；写了类别带上看板现在的先后
  dispatch --name 名 --category 类别 --difficulty easy|normal|hard --cwd 目录 (--prompt 文字 | --prompt-file 文件)
           --client AI --model 模型 --effort 档位|none --by user|main --reason 理由
           [--account 账号] [--quote 用户原话] [--company-confirmed] [--allow-misfit] [--path 会改的目录]… [--retry-of 任务]
           [--device 模拟器]… [--parent 主窗会话编号] [--parent-name 名] [--parent-client AI] [--request-id 编号] [--relay-test] [--cross-review true|false|互审配置JSON]
           [--why 原因] [--detail 哪里不行]（带 --retry-of 时记为什么重派）
  reassign 任务 --difficulty 难度 --client AI --model 模型 --effort 档位|none --by user|main --reason 理由
           [--category 类别] [--account 账号] [--quote 用户原话] [--company-confirmed] [--allow-misfit]    只改还在排队的
查看
  list [--parent 编号|--mine] [--status 状态]         show 任务        result 任务 [--wait 秒]
  process 任务 [--limit 50] [--before 游标 JSON] [--segment 第几个会话]
  export 任务 [--out 文件] [--process]               完整记录写成 Markdown，--process 连对话过程一起
操作
  say 任务 --text 文字 [--tier now|step|restart]     立即 / 当前步骤后（默认）/ 停下再续
  collect 任务 消息编号    就按这份结果收，清掉后台命令
  stop 任务 [--why 原因]     resume 任务 [--text 文字] [--why 原因] [--detail 哪里不行]
  permit 授权编号 allow|deny [--response JSON]
  takeover 任务              停后台并给出终端续接命令   takeover-release 任务
收件箱
  inbox [--parent 编号|--mine] [--all] [--for-user]   ack 编号…        escalate 编号
  transfer (--from 旧主窗 | --task 任务) --to 新主窗 [--to-name 名] [--to-client AI]
拒绝与暂停
  refusals [--client] [--model] [--category] [--list]  统计；--list 看逐条
  refusal-add --task 任务 --reason 原文 [--scope whole|partial] [--part 哪部分] [--tag 标签]…
  refusal-update 编号 [--tag 标签]… [--done-by 谁] [--prompt-added yes|no] [--void 理由]
  refusal-import 文件                                 导入旧记录（JSON 数组），重复的跳过
  old-tasks-import 文件                               导入旧系统派过的活，只用来算派发次数
验收结论（原因：ability unclear_task external user_change unspecified none）
  outcomes [--client] [--model] [--effort] [--category] [--difficulty] [--list]  能力统计；--list 看逐条，--by-difficulty 再按难度分开数
  outcome-set 任务 [--verdict first_pass|reworked|failed] [--cause 原因] [--detail 哪里不行]
              [--done-client AI --done-model 模型 --done-effort 档位]     补记、更正
  outcome-void 任务 --reason 理由
  outcome-import 文件 [--plan]                        导入旧记录推断的结论（JSON 数组），先备份库
  pause 账号 --reason 理由    unpause 账号`;

const { values: v, positionals: [cmd, ...rest] } = parseArgs({ allowPositionals: true, options: Object.fromEntries([
  ...['cross-review', 'cross_review', 'expr', 'name', 'category', 'cwd', 'prompt', 'prompt-file', 'client', 'model', 'effort', 'by', 'reason', 'account', 'quote', 'retry-of', 'parent', 'parent-name', 'request-id', 'status', 'wait', 'limit', 'before', 'text', 'tier', 'why', 'response', 'from', 'to', 'to-name', 'task', 'scope', 'part', 'done-by', 'prompt-added', 'void', 'parent-client', 'to-client', 'segment', 'out', 'verdict', 'cause', 'detail', 'done-client', 'done-model', 'done-effort', 'since', 'agy-log', 'difficulty'].map((k) => [k, { type: 'string' }]),
  ...['json', 'relay-test', 'simulate', 'force', 'mine', 'all', 'for-user', 'company-confirmed', 'list', 'process', 'help', 'plan', 'allow-misfit', 'by-difficulty', 'by-account'].map((k) => [k, { type: 'boolean' }]),
  ['path', { type: 'string', multiple: true }], ['tag', { type: 'string', multiple: true }], ['device', { type: 'string', multiple: true }]]) });
const settings = loadSettings();
const env = process.env, [myClient, me] = agentList.toSorted((a, b) => Boolean(a.sessionEnvLast) - Boolean(b.sessionEnvLast)).map((a) => [a.id, env[a.sessionEnv?.[0]]]).find(([, id]) => id) ?? [null, null];
const requestId = v['request-id'] ?? randomUUID();

const call = (op, args) => callApi(settings, op, args);
const time = (t) => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '';
const line = (t) => `${t.id.slice(0, 8)}  ${t.status.label}${t.status.quiet ? `（${t.status.note}）` : ''}${t.status.waitingFor ? `（等「${t.status.waitingFor}」）` : t.status.held ? `（${t.status.held}）` : ''}  ${t.name}  ${t.account}/${t.model}${t.effort ? '/' + t.effort : ''}${t.handoffs ? `  续接 ${t.handoffs} 次` : ''}${t.unread ? `  未读 ${t.unread}` : ''}`;
const option = (o) => `${o.available ? '可用' : '不可用'}  ${o.client}/${o.account}${o.needsUserQuote ? '（用户点名才用）' : ''}${o.needsCompanyConfirm ? '（要用户本次确认）' : ''}  ${o.blocked ?? [quotaLine(o.quota) || '未知', ...Object.values(o.hint ?? {})].join('；')}${o.models.length ? '\n      ' + o.models.map((m) => modelText(m)).join('  ') : ''}${o.notice ? '\n      ' + o.notice : ''}`;
const stat = (r) => `${r.client}/${r.model}  ${r.category}  派 ${r.dispatched} 次，整项拒绝 ${r.refused}，部分拒绝 ${r.partial}，占 ${r.rate ?? '?'}%${r.smallSample ? '（样本少）' : ''}`;
const rows = (list, f, empty) => list.length ? list.map(f).join('\n') : empty;
const outcomeStat = (r) => `${r.client}/${r.model}/${r.effort}  ${r.category}${r.difficulty === undefined ? '' : `  难度${DIFFICULTIES[r.difficulty] ?? '没填'}`}  派 ${r.dispatched}，一次做成 ${r.firstPass}（没异议 ${r.noObjection}），返工 ${r.reworked}，没做成 ${r.failed}，待定 ${r.pending}；能力不够 ${r.ability}（推断 ${r.abilityInferred}），占 ${r.rate ?? '?'}%，未说明 ${r.unspecified}${r.smallSample ? '（样本少）' : ''}${r.raiseEffort ? '  建议加档' : ''}`;
const outcomeRow = (r) => `${r.task.slice(0, 8)}  ${r.client}/${r.model}/${r.effort}  ${r.category}  ${r.verdictLabel}${r.causeLabel ? '·' + r.causeLabel : ''}  ${r.sourceLabel ?? ''}  ${r.name}${r.detail ? '：' + r.detail : ''}${r.doneBy ? `（后由 ${[r.doneBy.client, r.doneBy.model, r.doneBy.effort].filter(Boolean).join('/')} 做成）` : ''}`;

// 调度还是重启前的旧版：照常派、照常续，只是原因没记上
const staleNote = (r) => (v.why || v.detail) && !r?.outcomeTracking ? '\n统计要等调度重启后生效' : '';
const inTask = async () => { if (env.AGENT_TASK_ID) throw new CliError({ code: 'NESTED', message: '后台任务里不能再派活，把要派的写进结果交主窗' }); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const guardGone = async (ms) => { for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if (!await ask(settings, 'status')) return true; return false; };
const accountHealth = (a) => `${a.available ? '能派' : '不能派'}  ${a.client}/${a.account}${a.permission === 'named' ? '（点名才用）' : ''}  ${a.reason ?? [a.quota ?? '额度没读数', ...a.notes].join('；')}；在跑 ${a.running}，排队 ${a.queued}`;
// 只看一个账号时，别的不输出
const oneAccount = (h) => {
  if (!rest[0]) return h;
  if (!h.byAccount) throw new CliError({ code: 'OP', message: '在跑的调度还是旧版，重启后才能按账号看' });
  const found = h.byAccount.filter((a) => a.account === rest[0]);
  if (!found.length) throw new CliError({ code: 'ACCOUNT', message: `没有账号 ${rest[0]}，有的是：${h.byAccount.map((a) => a.account).join('、')}` });
  return { ...h, byAccount: found };
};
const alerts = (h) => h.alerts.map((a) => `\n! ${time(a.at)} ${a.message}${a.count > 1 ? `（${a.count} 次）` : ''}`).join('');

// 有哪些类别；写了类别的再列看板现在的先后和被跳过的
const boardText = (b) => !b?.lanes ? '' : '\n\n类别：' + b.lanes.map((l) => l.name + (l.note ? `（${l.note}）` : '')).join('、')
  + (!v.category || !b.hasBoard ? '' : `\n「${b.laneLabel}」现在的先后：` + (b.order.map((x) => `第 ${x.step + 1} 步 ${[x.account, x.model, x.effort].filter((k) => k && k !== 'none').join('/')}`).join('，') || '没有能用的')
    + b.skipped.map((x) => `\n  跳过 ${x.account}：${x.why}`).join(''));

const commands = {
  async cron() {
    const [action = 'list', id] = rest;
    if (action !== 'list') await inTask();
    const { expr, name, category, difficulty, cwd } = v;
    const prompt = v['prompt-file'] ? fs.readFileSync(v['prompt-file'], 'utf8') : v.prompt;
    const result = await call('cron', { action, id, expr, name, category, difficulty, cwd, prompt });
    return [result, data => JSON.stringify(data, null, 2)];
  },
  async guard() { const { stamp } = await import('./lib/serve.mjs'); process.exitCode = await guard(settings, stamp); },
  async serve() { const { serve } = await import('./lib/serve.mjs'); await serve(settings); },
  async start() {
    if (env.AGENT_TASK_ID) throw new CliError({ code: 'NESTED', message: '不能从后台任务的作业树启动正式服务' });
    try { const h = await call('health'); return [h, () => '已经在跑']; } catch (e) { if (e.code !== 'DOWN') throw e; }
    fs.mkdirSync(path.join(settings.data, 'logs'), { recursive: true });
    // 守护还在、正等着重试：叫它马上拉；正在停就等它退完再起新的
    let code = null; const g = await ask(settings, 'retry');
    if (g?.state === 'stopping') await guardGone(70_000);
    if (!g || g.state === 'stopping') {
      const out = fs.openSync(path.join(settings.data, 'logs', 'scheduler.log'), 'a');
      const child = spawn(process.execPath, ['--no-warnings', import.meta.filename, 'guard'], { detached: true, stdio: ['ignore', out, out], windowsHide: true, cwd: settings.data });
      child.on('exit', (c) => { code = c ?? 1; }); child.unref();
    }
    for (let i = 0; i < 180 && code === null; i++) { await new Promise((r) => setTimeout(r, 500)); try { return [await call('health'), (h) => `起来了，Paseo ${h.paseo}，账号：${h.accounts.join('、')}`]; } catch (e) { if (e.code !== 'DOWN') throw e; } }
    throw new CliError({ code: 'START', message: '没起来，看 ' + path.join(settings.data, 'logs', 'scheduler.log') });
  },
  async restart() {
    if (v.force) throw new CliError({ code: 'INVALID', message: 'restart 不接受 --force' });
    const old = await call('health');
    if (!old.runtime) throw new CliError({ code: 'INCOMPATIBLE', message: '旧版或底座失联，先核对并排空，不自动停任务' });
    const { instance, paseoVersion, paseoPort, paseoDir } = settings;
    const target = { instance, protocol: 1, paseoVersion, paseoPort, paseoDir };
    const plan = await call('restart-plan', target);
    const format = p => JSON.stringify(p, null, 2);
    if (v.plan) return [plan, format];
    if (plan.action !== 'restart') throw new CliError({ code: 'INCOMPATIBLE', message: '保留原任务，先排空再换底座。' + format(plan) });
    await call('restart', { generation: old.runtime.generation, ...target });
    let started = false;
    for (let i = 0; i < 240; i++) {
      await wait(250);
      try {
        const now = await call('health');
        if (now.pid === old.pid) continue;
        if (now.runtime?.generation !== old.runtime.generation)
          throw new CliError({ code: 'CHANGED', message: '底座已换代，请核对任务' });
        return [now, h => '调度已重启，底座未变，在跑 ' + h.running + '，待核对 ' + h.unverified];
      } catch (e) {
        if (e.code !== 'DOWN') throw e;
        if (!started && !await ask(settings, 'status')) { started = true; await commands.start(); }
      }
    }
    throw new CliError({ code: 'DOWN', message: '调度未按时接回，底座未要求停止，请查 health' });
  },
  async shutdown() {
    try { await call('shutdown', { force: v.force }); }
    catch (e) {
      // API 失联时绝不把普通关停提升为强停。先恢复控制，再由调度检查 BUSY。
      if (e.code !== 'DOWN') throw e;
      const g = await ask(settings, 'status');
      if (!g || g.state !== 'waiting') throw e;
      await commands.start();
      await call('shutdown', { force: v.force });
    }
    await guardGone(10_000);
    return [{ stopped: true }, () => '已停'];
  },
  'auto-restart': async () => {
    if (rest[0] && !['on', 'off'].includes(rest[0])) throw new CliError({ code: 'MISSING', message: '写 on 或 off' });
    const on = autoRestart(settings, rest[0] ? rest[0] === 'on' : undefined);
    return [{ autoRestart: on }, () => `意外退出自动拉起：${on ? '开' : '关'}`];
  },
  ...Object.fromEntries(Object.keys(SWITCHES).map((name) => [name, async () => {
    if (rest[0] && !['on', 'off'].includes(rest[0])) throw new CliError({ code: 'MISSING', message: '写 on 或 off' });
    const word = (on) => on ? '开' : '关', want = rest[0] ? rest[0] === 'on' : undefined, client = rest[1];
    if (client && !(byClient(name) && SWITCH_CLIENTS.includes(client))) throw new CliError({ code: 'MISSING', message: byClient(name) ? `客户端只能是 ${SWITCH_CLIENTS.join('、')}` : `${name} 不分客户端` });
    const on = switchOn(settings, name, want, client);
    if (!byClient(name)) return [{ [SWITCHES[name]]: on }, () => `${SWITCH_LABELS[name]}：${word(on)}`];
    const each = Object.fromEntries(SWITCH_CLIENTS.map((c) => [c, switchOn(settings, name, undefined, c)]));
    return [{ [SWITCHES[name]]: each }, () => `${SWITCH_LABELS[name]}：${Object.entries(each).map(([c, v]) => `${c} ${word(v)}`).join('，')}`];
  }])),
  context: async () => [await call('context'), (r) => rows(r, (t) => `${t.task.slice(0, 8)}  ${t.name}  ${t.account}/${t.model}  会话记录 ${t.record ?? '读不到'}，底座 ${t.engine ?? '没报'}  线 ${t.first}${t.custom ? '（单设）' : ''}，之后每 ${t.step}${t.reminded ? `  ${t.reminded.by === 'hook' ? '钩子' : '调度'}在 ${t.reminded.used} 时提醒过` : ''}`, '没有在跑的任务')],
  relay: async () => [await call('relay', { task: rest[0], simulate: v.simulate }), r => JSON.stringify(r, null, 2)],
  'context-line': async () => [await call('context-line', { task: rest[0], first: Number(rest[1]) }), (r) => `${r.task.slice(0, 8)} 这个会话到 ${r.first} 就提醒`],
  async 'patrol-compare'() {
    // 只读本机记录，不经过调度程序
    const { compare, format } = await import('../window/lib/patrol-compare.mjs');
    return [await compare({ data: settings.data, since: v.since, agyLog: v['agy-log'] }), format];
  },
  health: async () => [await call('health', { byAccount: !!v['by-account'] || !!rest[0] }).catch(async (e) => {
    if (e.code !== 'DOWN') throw e;
    const s = readState(settings), g = await ask(settings, 'status');
    if (g) e.message = `调度程序没在跑，守护正在拉起${s.last ? `（上次意外退出：${s.last.reason}）` : ''}`;
    else if (s.gaveUp) e.message = `调度程序没在跑，${time(s.gaveUp.at)} 已停止自动拉起：${s.gaveUp.reason}`;
    throw e;
  }).then(oneAccount), (h) => rest[0] ? h.byAccount.map(accountHealth).join('\n') : `${h.ok ? '正常' : '执行后台没在跑'}；Paseo ${h.paseo ?? '-'}；底座 ${h.runtime?.pid ?? '-'}，待核对 ${h.unverified ?? '-'}；在跑 ${h.running}，排队 ${h.queued}${Object.keys(h.paused).length ? '；暂停：' + Object.keys(h.paused).join('、') : ''}${h.guard.attached && h.guard.autoRestart ? '' : '；自动拉起没开'}${alerts(h)}${(h.byAccount ?? []).map((a) => '\n' + accountHealth(a)).join('')}`],
  options: async () => {
    const list = await call('options', { category: v.category });
    if (v.json) return [list];
    const board = await call('board-advice', { category: v.category, difficulty: v.difficulty, parent: v.parent ?? me }).catch((e) => { if (e.code === 'OP') return null; throw e; });
    return [list, (r) => rows(suggested(r), option, '没有账号') + boardText(board)];
  },
  reassign: async () => [await inTask() ?? await call('reassign', { task: rest[0], by: me, shell: SHELL, category: v.category, difficulty: v.difficulty, allowMisfit: v['allow-misfit'], client: v.client, model: v.model, effort: v.effort, account: v.account, chosenBy: v.by, reason: v.reason, userQuote: v.quote, companyConfirmed: v['company-confirmed'] }), (t) => '已改派：' + line(t) + (t.warning ? '\n' + t.warning : '')],
  dispatch: async () => [await inTask() ?? await call('dispatch', { cross_review: JSON.parse(v['cross-review'] ?? v.cross_review ?? 'false'), requestId, relayTest: v['relay-test'], shell: SHELL, difficulty: v.difficulty, allowMisfit: v['allow-misfit'], devices: v.device, parentClient: v['parent-client'] ?? (v.parent && v.parent !== me ? undefined : myClient), parent: v.parent ?? me, parentName: v['parent-name'], name: v.name, category: v.category, cwd: v.cwd ?? process.cwd(), prompt: v.prompt ?? (v['prompt-file'] && fs.readFileSync(v['prompt-file'], 'utf8')), client: v.client, model: v.model, effort: v.effort, account: v.account, chosenBy: v.by, reason: v.reason, userQuote: v.quote, companyConfirmed: v['company-confirmed'], paths: v.path, retryOf: v['retry-of'], why: v.why, whyDetail: v.detail }), (t) => (t.duplicate ? '这个请求已经派过：' : '已派：') + line(t) + (t.warning ? '\n' + t.warning : '') + (t.reminder ? '\n' + t.reminder : '') + staleNote(t)],
  list: async () => [await call('list', { parent: v.parent ?? (v.mine ? me : undefined), status: v.status }), (r) => rows(r, line, '没有任务')],
  show: async () => [await call('show', { task: rest[0] }), (t) => [line(t), ...(t.cross_review ? [`互审 ${JSON.stringify(t.cross_review)}`] : []), `目录 ${t.cwd}`, `选人 ${t.chosenBy === 'user' ? '用户点名：' + t.userQuote : '主窗指定'}；${t.reason}；${t.pickHow}`, ...t.runList.map((r) => `第 ${r.n} 轮 ${time(r.startedAt)} → ${time(r.endedAt) || '…'} ${r.reasonLabel ?? ''} ${r.detail ?? ''}`), ...t.messages.map((m) => `插话 ${time(m.at)}（${m.effective}）${m.text.slice(0, 80)}`), ...t.permissions.map((p) => `等授权 ${p.id} ${p.title}`)].join('\n')],
  async result() {
    const end = Date.now() + Number(v.wait ?? 0) * 1000; let r;
    do { r = await call('result', { task: rest[0] }); if (!['running', 'queued', 'unverified'].includes(r.status.code)) break; await new Promise((x) => setTimeout(x, 1000)); } while (Date.now() < end);
    return [r, (x) => `${x.status.label}${x.detail ? `（${x.detail}）` : ''}${x.renewals?.length ? `\n${x.renewals.join('；')}` : ''}\n${x.text ?? ''}`];
  },
  process: async () => [await call('process', { task: rest[0], limit: v.limit ? Number(v.limit) : undefined, segment: v.segment ? Number(v.segment) : undefined, before: v.before && JSON.parse(v.before) }), (p) => p.entries.map((e) => `${time(e.at)} ${e.type}: ${String(e.text ?? e.name ?? '').replace(/\s+/g, ' ').slice(0, 200)}`).join('\n')],
  async export() {
    const r = await call('export', { task: rest[0], process: v.process }); if (!v.out) return [r, (x) => x.markdown];
    fs.writeFileSync(v.out, r.markdown); return [{ task: r.task, file: path.resolve(v.out) }, (x) => '已写到 ' + x.file];
  },
  'old-tasks-import': async () => [await call('old-tasks-import', { rows: JSON.parse(fs.readFileSync(rest[0], 'utf8')) }), (r) => `新加 ${r.added} 条，重复 ${r.duplicate} 条`],
  'refusal-import': async () => { const j = JSON.parse(fs.readFileSync(rest[0], 'utf8').replace(/^\uFEFF/, '')); return [await call('refusal-import', { rows: Array.isArray(j) ? j : j.rows ?? j.refusals }), (r) => `新加 ${r.added} 条，重复跳过 ${r.duplicate} 条${r.bad.map((b) => `\n第 ${b.index + 1} 条没导入：${b.reason}`).join('')}`]; },
  say: async () => [await call('say', { task: rest[0], text: v.text, tier: v.tier, requestId }), (m) => `已送达，实际方式：${m.label}`],
  collect: async () => [await call('collect', { task: rest[0], notice: Number(rest[1]), by: me }), line],
  stop: async () => [await call('stop', { task: rest[0], why: v.why }), line],
  resume: async () => [await call('resume', { task: rest[0], text: v.text, requestId, why: v.why, whyDetail: v.detail }), (r) => '已续跑' + (r.reminder ? '\n' + r.reminder : '') + staleNote(r)],
  permit: async () => [await call('permit', { id: rest[0], decision: rest[1], response: v.response && JSON.parse(v.response) }), (p) => p.decision === 'allow' ? '已允许' : '已拒绝'],
  takeover: async () => [await call('takeover', { task: rest[0] }), (t) => `后台已停干净。到 ${t.cwd} 运行：\n${t.line}\n${t.notes.map((n) => '· ' + n).join('\n')}`],
  'takeover-release': async () => [await call('takeover-release', { task: rest[0] }), line],
  inbox: async () => [await call('inbox', { parent: v.parent ?? (v.mine ? me : undefined), all: v.all, forUser: v['for-user'] }), (r) => rows(r, (i) => `${i.id}  ${time(i.at)}  ${i.name}  ${i.summary}`, '没有未读')],
  ack: async () => [await call('ack', { ids: rest.map(Number), parent: v.parent }), (r) => `签收 ${r.acked} 条`],
  escalate: async () => [await call('escalate', { id: Number(rest[0]) }), () => '已标给用户'],
  transfer: async () => [await call('transfer', { from: v.from, task: v.task, to: v.to, toName: v['to-name'], toClient: v['to-client'] }), (r) => `转了 ${r.moved} 个任务，未读 ${r.unread} 条`],
  refusals: async () => { const q = { client: v.client, model: v.model, category: v.category }; return v.list ? [await call('refusals', q), (r) => rows(r, (x) => `${x.id}  ${time(x.at)}  ${x.client}/${x.model}  ${x.category}  ${x.scope === 'whole' ? '整项' : '部分'}${x.void_reason ? '（已作废）' : ''}  ${x.reason}`, '没有记录')] : [await call('refusal-stats', q), (r) => rows(r, stat, '没有记录')]; },
  'refusal-add': async () => [await call('refusal-add', { task: v.task, reason: v.reason, scope: v.scope, part: v.part, tags: v.tag, client: v.client, model: v.model, category: v.category }), (r) => `已记，编号 ${r.id}`],
  'refusal-update': async () => [await call('refusal-update', { id: Number(rest[0]), tags: v.tag, doneBy: v['done-by'], promptAdded: v['prompt-added'] && v['prompt-added'] === 'yes', voidReason: v.void }), () => '已更新'],
  outcomes: async () => { const q = { client: v.client, model: v.model, effort: v.effort, category: v.category, difficulty: v.difficulty, byDifficulty: v['by-difficulty'] }; return v.list ? [await call('outcomes', q), (r) => rows(r, outcomeRow, '没有记录')] : [await call('outcome-stats', q), (r) => rows(r, outcomeStat, '没有记录')]; },
  'outcome-set': async () => [await call('outcome-set', { task: rest[0], verdict: v.verdict, cause: v.cause, detail: v.detail, doneBy: v['done-model'] && { client: v['done-client'], model: v['done-model'], effort: v['done-effort'] } }), outcomeRow],
  'outcome-void': async () => [await call('outcome-set', { task: rest[0], voidReason: v.reason ?? '' }), outcomeRow],
  'outcome-import': async () => [await call('outcome-import', { rows: JSON.parse(fs.readFileSync(rest[0], 'utf8').replace(/^\uFEFF/, '')), plan: v.plan }), (r) => `${r.plan ? '只看不写：' : ''}新加 ${r.added}，更新 ${r.updated}，重复 ${r.duplicate}，主窗确认过没动 ${r.kept}，没导入 ${r.bad.length}${r.backup ? `；导入前的库备份在 ${r.backup}` : ''}${r.bad.map((b) => `\n第 ${b.index + 1} 条：${b.reason}`).join('')}`],
  pause: async () => [await call('pause', { account: rest[0], reason: v.reason }), () => '已暂停派活'],
  unpause: async () => [await call('unpause', { account: rest[0] }), () => '已恢复派活'],
};

if (!cmd || v.help || !Object.hasOwn(commands, cmd)) { console.log(HELP); process.exitCode = cmd && !v.help ? 2 : 0; }
else {
  try {
    const r = await commands[cmd]();
    if (r) console.log(v.json ? JSON.stringify(r[0], null, 2) : r[1](r[0]));
  } catch (e) {
    if (e.code === 'OP' && cmd.startsWith('outcome')) e.message = '统计要等调度重启后生效';
    if (v.json) console.log(JSON.stringify({ ok: false, error: { code: e.code ?? 'ERROR', message: e.message, ...(e.options ? { options: e.options } : {}) } }, null, 2));
    else console.error(e.message + (e.options?.length ? '\n现在可用：\n' + e.options.map(option).join('\n') : ''));
    process.exitCode = 1;
  }
}
