// 把一句大白话交给选中的 AI，在新的 Herdr 窗口里办：添加 Agent、定账号什么时候能派、改派活提示词。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, sharedFile } from './settings.mjs';
import { field, loadRegistry, run, UserError } from './util.mjs';

const SCRIPT = path.join(ROOT, 'window', 'open-window.mjs');
const TIMEOUT = 420_000; // 新面板的终端最多等 90 秒，之后冷启动的客户端可能要两轮起名再核对投递
const slash = (p) => String(p).replaceAll('\\', '/');

export const windowName = (text) => `添加Agent·${Array.from(text.replace(/[<>＜＞\x00-\x1f\x7f\s\u0085]+/g, ' ').trim()).slice(0, 16).join('').trim()}`;
const oneLine = (text) => text.trim().replace(/\s*\n\s*/g, '；'); // 没有哪个客户端能把换行当成「还没发完」
const accountName = (account) => field(account.command || account.label || account.id, 40);

function scheduleRequest(text, account, registry) {
  const now = field(account.schedule?.text, 400) || ({ auto: '一直自动', named: '一直点名才用', off: '一直停用' }[account.dispatch] ?? '没设');
  return `【独立窗口】用户在 Agent 中控台「派活」页给账号 ${accountName(account)}（编号 ${account.id}）点了「自定义」，要你定好它什么时候能派活。窗口名已经起好，不用报名，也不用等确认。`
    + `用户的要求：「${oneLine(text)}」。现在的设置：${now}。`
    + `先运行 node ${registry} set-schedule ${account.id} 看写法，再加 --data 写入；JSON 从标准输入传（--data -）最稳。写入会整份替换旧规则，用户只说改一部分时，把没提到的旧规则带上。`
    + '只改这一个账号的时间规则，别的都不动。时间按北京时间。要求里没说的时段，按现在的设置算；真有两种理解、结果会差很多时，才在这里问用户一句。'
    + '写完读回核对，用一两句话告诉用户：什么时候自动、什么时候要点名、什么时候停用，现在是哪一档。用户接着说要改，就在这里继续改。';
}

/** 派活页上每段提示词怎么改。键是 Dispatch.prompts() 给的 id。 */
export function promptTargets(settings) {
  const agents = slash(settings.agents);
  // 公共脚本目录里装了对应的脚本或技能才提，没有就不让 AI 去找
  const has = (name) => fs.existsSync(path.join(settings.agents, name));
  const lint = has('maintenance/ai-lint.py') ? `写完跑 python ${agents}/maintenance/ai-lint.py，这次引入的问题修掉。` : '';
  const guide = settings.guide ? slash(settings.guide) : null;
  return {
    rules: ['总规则', settings.rules && `文件 ${slash(settings.rules)}，只动「${settings.rulesSection}」一节里讲派活、拒绝、点名的条目，改完更新文件开头的日期和说明。${lint}`],
    skill: ['派活操作指南', guide && `文件 ${guide}，只动「${settings.skillSections.join('」「')}」这几节。${lint}`],
    // 装着的那份改了会和安装记录对不上，只能在源码里改
    tool: ['工具说明', `文件 ${settings.repo ? slash(path.join(settings.repo, 'scheduler', 'mcp.mjs')) : '管家源码仓库里的 scheduler/mcp.mjs'}，只动 INSTRUCTIONS 和 options、dispatch 两个工具的说明文字，不改程序。`
      + `装着的是 ${slash(settings.schedulerMcp)}，只拿来看，别直接改${settings.repo ? '' : '；不知道源码在哪就问用户，没有源码就改不了，直接告诉他'}。`
      + (has('skills/dev-branch-worktree') ? '按技能 dev-branch-worktree 在工作树里改' : '在单独的分支上改')
      + '，跑 node --test scheduler/test/mcp.test.mjs，过了再合并回 main，不推远端，然后在主目录运行 node scripts/pack.mjs 出包，按仓库 AGENTS.md 写的命令装上。已经开着的窗口要重开才读到新的。'],
  };
}

function promptRequest(text, key, settings) {
  const [name, where] = promptTargets(settings)[key];
  const guide = settings.guide ? slash(settings.guide) : '还没配置';
  return `【独立窗口】用户在 Agent 中控台「派活」页点了「改提示词 · ${name}」，要跟你商量着改 AI 派活挑人时读的提示词。窗口名已经起好，不用报名，直接开始。`
    + `用户的要求：「${oneLine(text)}」。要改的是：${where}`
    + '先读原文，用平实的话告诉用户打算改哪几句，逐条列出改前和改后，等用户在这里说行再写；用户接着提意见就接着改。'
    + `用户同意后就算同意改规则，不用再另外请示。改前把原文件备份到 ${slash(fs.existsSync(settings.agents) ? settings.agents : settings.stateDir)}/backups 下新建的目录。只改说好的那几句，别的不动。`
    + `派活的提示词一共三段：总规则、派活操作指南（${guide}）、工具说明。改的意思如果和另外两段冲突，指出来问用户要不要一起改。`
    + '难度和型号配不配、低额度先跳过、停用、点名、账号的时间规则这些是程序在把关，光改文字不会变，用户想改的是这类就直说。'
    + '写完读回核对，用一两句话告诉用户改好了什么、什么时候生效。';
}

function requestText(text, settings) {
  return '【独立窗口】用户在 Agent 中控台点了「添加 Agent」，要你直接办好。窗口名已经起好，不用报名，也不用等确认。'
    + `用户的要求：「${oneLine(text)}」。`
    + (fs.existsSync(path.join(settings.agents, 'skills/new-agent-init/SKILL.md'))
      ? `按技能 ${slash(settings.agents)}/skills/new-agent-init/SKILL.md 办。`
      : `照 ${slash(settings.manager)}/README.md 的「接到自己的 AI」办。`)
    + '先看总登记里已经有哪些 AI 和账号，别重复加。'
    + '编号、命令名、目录、线路这些照现有习惯自己定，不要让用户填。查、装、登记、接规则和钩子、验收都由你做完。'
    + '只有登录、扫码、付款这类必须用户本人做的才停下来，一次说清要点哪里，用户做完你接着办。'
    + '最后用一两句话告诉用户：加了什么，怎么打开。';
}

export class Opener {
  constructor(settings, { focus = null, runner = null } = {}) {
    this.settings = settings;
    this.focus = focus;
    this.run = runner || ((payload) => this.runScript(payload));
    this.busy = false;
  }

  async runScript(payload) {
    const herdr = this.settings.herdr();
    const done = await run(process.execPath, ['--no-warnings', SCRIPT], { timeout: TIMEOUT, input: JSON.stringify(payload),
      env: { ...herdr.env, HERDR_BIN_PATH: herdr.bin } });
    return JSON.parse(done.stdout.trim().split(/\r?\n/).at(-1));
  }

  async open(payload) {
    const text = payload.text;
    if (typeof text !== 'string' || !text.trim() || Array.from(text).length > 4000) throw new UserError('写一句你想怎么做');
    const accounts = new Map(loadRegistry(this.settings.registry).accounts.map((a) => [a.id, a]));
    const pick = (value) => (typeof value === 'string' ? accounts.get(value) : undefined);
    const account = pick(payload.account), target = pick(payload.schedule);
    if (payload.schedule !== undefined && payload.schedule !== null && !target?.launcher) throw new UserError('没有这个账号，刷新后再试');
    if (!account?.launcher) throw new UserError('请选一个能用的 AI');
    const prompt = payload.prompt ?? null;
    if (prompt !== null && (typeof prompt !== 'string' || !Object.hasOwn(promptTargets(this.settings), prompt) || target)) {
      throw new UserError('没有这段提示词，刷新后再试');
    }
    if (prompt !== null && !promptTargets(this.settings)[prompt][1]) throw new UserError('这段提示词的文件位置还没配置');
    let name, request;
    if (target) [name, request] = [`自定义时间·${accountName(target)}`, scheduleRequest(text, target, slash(sharedFile(this.settings.agents, this.settings.manager, 'bin/agents-registry.mjs')))];
    else if (prompt) [name, request] = [`改提示词·${promptTargets(this.settings)[prompt][0]}`, promptRequest(text, prompt, this.settings)];
    else [name, request] = [windowName(text), requestText(text, this.settings)];
    if (this.busy) throw new UserError('上一个窗口还在打开，请稍等');
    this.busy = true;
    let done;
    try {
      done = await this.run({ account: account.id, name, text: request, cwd: this.settings.workDir });
    } catch {
      throw new UserError('没等到 Herdr 的结果。先去 Herdr 看看窗口开了没有，再决定要不要重试');
    } finally { this.busy = false; }
    const pane = done.paneId;
    if (done.error) {
      throw new UserError((pane ? '窗口开了，但没确认它收到，先去 Herdr 看一眼，别急着重试：' : '窗口没开成：') + field(done.error, 300));
    }
    try { await this.focus?.(pane); } catch {} // 它已经在干了，只是没调到前面
    return { ok: true, paneId: pane };
  }
}
