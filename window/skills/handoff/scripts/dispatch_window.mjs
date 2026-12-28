// 开独立窗口：在目标 Herdr 工作区开新标签页 → 带窗口名启动客户端 → 核验双命名和会话身份 → 投第一句 → 写启动凭据。
// 只由 window/bin/dispatch-launch.mjs 起，用哪个账号、型号、档位它已经定好（DISPATCH_MCP_CHOICE 的 route），这里不再选号，也不换号。
//
//   node dispatch_window.mjs --project <Herdr 工作区名> --name <窗口名> --task <任务.md 绝对路径> --independent
//                            [--temporary] [--category <类别>] [--cwd <目录>] [--focus] [--trust-cwd] [--dry-run]
//
// --temporary：主窗为自己测试开的临时窗口，记进临时窗口登记，开它的主窗和窗口巡查可以直接关。
// 目录信任只在有依据时带到目标账号（lib/folder-trust.mjs）；--trust-cwd 只在用户本次亲自指定这个目录时加。
// 工作区按名字找（不分大小写），找不到就报错（退出码 2），不自己建。--cwd 默认 <项目根目录>\<项目名>（window.json 的 projects）。
// 退出码 2、6 都是还没开窗就停下；1 是开过窗但没确认成，看任务目录的 启动状态.json。
import '../../../bin/herdr-real-entry.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runtimeHerdr } from '../../../hooks/dispatch-reports.mjs';
import { SETTINGS } from '../../../lib/settings.mjs';
import { getHerdrPane, identifyWindow, sameTerminal, sameWindow } from '../../../bin/window-identity.mjs';
import { awaitReadyProbe, normalizeWindowName, startNamedWindow, submitDispatchedPrompt } from '../../../bin/window-naming.mjs';
import { recordDispatched } from '../../../lib/pool-record.mjs';
import { agentOf, cleanEnv, unsupported } from '../../../../src/agents/index.mjs';
import { HANDOFF_CATEGORIES } from './handoff-pool.mjs';
import { carryTrust, describeTrust } from '../../../lib/folder-trust.mjs';
import { notifyBlocked, settleStartup } from '../../../lib/startup-guard.mjs';
import { liveSessionNames } from '../../../lib/resume-checks.mjs';
import { createTemporaryWindows } from '../../../bin/temporary-windows.mjs';
import { account as accountOf, accountEnv, accountHome } from '../../../bin/agents-registry.mjs';

const LOG = path.join(os.homedir(), '.claude', 'auto-handoff.log');
const temporary = process.argv.includes('--temporary');
const RECEIPT = process.env.DISPATCH_MCP_RECEIPT;
const HERDR = process.env.HERDR_BIN_PATH;

function arg(name, dflt = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : dflt;
}
const flag = (name) => process.argv.includes(`--${name}`);
function die(code, msg) {
  console.error(msg);
  process.exit(code);
}
if (!flag('independent') || !process.env.DISPATCH_MCP_CHOICE || !flag('dry-run') && !RECEIPT)
  die(2, '新任务统一用 agent_control MCP 的 dispatch（默认后台）；用户自己接管的独立窗口填 mode=window, independent=true。');
function herdr(...args) { return herdrWithin(120000, ...args); }
function herdrWithin(timeout, ...args) {
  const r = spawnSync(HERDR, args, { encoding: 'utf8', windowsHide: true, timeout });
  const out = (r.stdout || '').trim();
  if (r.status !== 0) throw new Error(`herdr ${args.slice(0, 2).join(' ')} 失败：${(r.error?.code || r.stderr || out || '无回执').trim().slice(0, 400)}`);
  try { return JSON.parse(out); } catch { return out; }
}

if (!HERDR || process.env.HERDR_ENV !== '1') die(2, '不在 herdr 面板里，没法开窗口；把窗口名和任务告诉他，让他自己开。');
const caller = identifyWindow({ herdr });
if (!caller.verified || (!flag('dry-run') && !caller.canDispatch)) {
  die(2, '无法核验本窗口的 Herdr 派活身份：' + caller.reason);
}
const project = arg('project');
const name = normalizeWindowName(arg('name'));
if (!project || !name) die(2, '需要 --project 和有效的 --name（最多 80 字）。');

const wsList = herdr('workspace', 'list').result.workspaces;
const ws = wsList.find((w) => w.label.toLowerCase() === project.toLowerCase());
if (!ws) die(2, `herdr 里没有叫「${project}」的工作区。现有：${wsList.map((w) => w.label).join('、')}`);

const duplicateTab = herdr('tab', 'list', '--workspace', ws.workspace_id).result.tabs.find((tab) => tab.label === name);
if (duplicateTab) die(6, `工作区「${ws.label}」的标签页「${duplicateTab.label}」（${duplicateTab.tab_id}）已开着，请换个名字。`);
if (liveSessionNames().has(name)) die(6, `已有同名的会话「${name}」在运行，请换个名字。`);
const duplicatePane = herdr('pane', 'list', '--workspace', ws.workspace_id).result.panes.find((pane) => pane.terminal_title_stripped === name);
if (duplicatePane) die(6, `工作区「${ws.label}」的面板「${duplicatePane.terminal_title_stripped}」（${duplicatePane.pane_id}）已开着，请换个名字。`);

const task = arg('task');
const category = arg('category', 'general');
if (!task || !path.isAbsolute(task) || !fs.existsSync(task)) die(2, `任务文件不存在（要绝对路径）：${task}`);
if (!HANDOFF_CATEGORIES.has(category)) die(2, '--category 只能是 ' + [...HANDOFF_CATEGORIES].join('、'));
const cwd = arg('cwd') || path.join(SETTINGS.projects, project);
if (!fs.existsSync(cwd)) die(2, `目录不存在：${cwd}`);

const parent = caller.paneId;
const parentName = herdr('pane', 'get', parent).result.pane.terminal_title_stripped || '主窗口';
const parentIdentity = { paneId: caller.paneId, tabId: caller.tabId, workspaceId: caller.workspaceId,
  terminalId: caller.terminalId, client: caller.client, sessionId: caller.sessionId, name: parentName };
// 发起窗自己的派活变量不带进新窗
const roleEnv = ['DISPATCH_ROLE', 'DISPATCH_MAIN', 'DISPATCH_MAIN_PANE', 'DISPATCH_TOKEN', 'DISPATCH_RESULT_FILE', 'DISPATCH_LEDGER',
  'DISPATCH_MCP_RECEIPT', 'DISPATCH_MCP_CHOICE', 'DISPATCH_REPORTS'].flatMap(name => ['--env', name + '=']);
const tabArgs = ['tab', 'create', '--workspace', ws.workspace_id, '--cwd', cwd,
  ...(flag('focus') ? [] : ['--no-focus']), ...roleEnv];
function tabArgsFor(step) {
  const env = [`AI_POOL_ACCOUNT=${step.accountId}`, `AI_POOL_CATEGORY=${category}`, `AI_POOL_TASK=${task}`];
  // 账号靠登记里的目录变量区分：启动入口按这个值决定开同家的哪个号。
  env.push(...Object.entries(accountEnv(step.accountId)).map(([key, value]) => `${key}=${value}`));
  // Every new tab starts with no inherited native session identity, whatever client it runs.
  env.push(...Object.entries({ ...cleanEnv(), ...own.launchEnv?.(step.effort) }).map(([key, value]) => `${key}=${value}`));
  return [...tabArgs, ...env.flatMap(item => ['--env', item])];
}
const agentLabel = (step) => `${step.kind}${step.model ? ` ${step.model}` : ''}（${step.effort ? `${step.effort}，` : ''}${step.accountId}）`;
const launchFile = path.join(path.dirname(task), '启动状态.json');
const exactHerdr = runtimeHerdr();
const prompt = `【独立窗口】${name}，请读任务 ${task}。用户会直接与你对话。` +
  '先按交接要求报窗口名和要做的事，然后等待用户回复。' +
  '启动已核验原生会话名和 Herdr 标签一致，不另改名。';

const step = await chosenRoute();
async function chosenRoute() {
  const choice = JSON.parse(process.env.DISPATCH_MCP_CHOICE);
  if (choice.route) return choice.route;
  // 装新版那一刻正在开窗的旧进程只给了选择条件，没给定好的号
  const { catalog, chooseRoute } = await import('../../../bin/dispatch-launch.mjs');
  try { return chooseRoute(category, choice, catalog(category)); } catch (e) { return die(2, e.message); }
}
const own = agentOf(step.kind).window;
if (!own?.open) die(2, unsupported(step.kind, '开独立窗口') + '。没有打开任何窗口。');
// 有的客户端型号要换成它认的写法，或先核对认不认这个档位（window.prepare）
let ready = null;
const agentArgs = () => ready?.args ?? own.args(step);
try {
  ready = await own.prepare?.(step, { accountArgs: accountOf(step.accountId).args, home: accountHome(step.accountId) });
  if (ready) Object.assign(step, { model: ready.model, effort: ready.effort });
} catch (e) { die(2, `${e.message}\n没有打开任何窗口。`); }

if (flag('dry-run')) {
  console.log(JSON.stringify({ dryRun: true, workspace: ws.workspace_id, cwd, name, parentName, category, route: step,
    trust: carryTrust({ kind: step.kind, accountId: step.accountId, dir: cwd, userDirs: flag('trust-cwd') ? [cwd] : [], write: false }),
    args: agentArgs(), tabArgs: tabArgsFor(step), naming: 'startNamedWindow', first: prompt }, null, 1));
  process.exit(0);
}
if (fs.existsSync(launchFile)) die(2, '已有启动状态，先核对原面板，不原地重复发：' + launchFile);

const log = (s) => { try { fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${s}\n`); } catch {} };
let pane = null, child = null, launch = null;
function checkpoint(stage, fields = {}) {
  const next = { ...(launch || { version: 1, task, name, project, category, cwd:arg('cwd'), parent: parentIdentity, workspaceId: ws.workspace_id,
    ledger: null, independent: true, ...(temporary && { temporary }) }),
    ...fields, stage, at: new Date().toISOString() };
  if (!launch) fs.writeFileSync(launchFile, JSON.stringify(next) + '\n', { flag: 'wx' });
  else {
    const nextFile = launchFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(nextFile, JSON.stringify(next) + '\n');
    fs.renameSync(nextFile, launchFile);
  }
  launch = next;
}
const dispatchedAt = Date.now();
const { previousSessions, assertFresh, nativeSettings } = await import('../../../bin/dispatch-launch.mjs');
try {
  const trust = carryTrust({ kind: step.kind, accountId: step.accountId, dir: cwd, userDirs: flag('trust-cwd') ? [cwd] : [] });
  log(`${describeTrust(trust)}：${trust.dir}（${step.accountId}）`);
  if (!sameWindow(parentIdentity, getHerdrPane(parent, { herdr }))) throw new Error('开窗前发现原窗口会话已换，没有开窗');
  const agents = herdr('agent', 'list').result.agents;
  const panes = herdr('pane', 'list', '--workspace', ws.workspace_id).result.panes;
  const previous = previousSessions(step.kind, step.accountId, [...agents, ...panes]);
  checkpoint('creating-pane', { account: step.accountId, model: step.model, effort: step.effort, skipAuthorization: step.skip_authorization || null, dispatchedAt, who: agentLabel(step), pane: null, anchor: null, child: null, error: null });
  const tab = herdr(...tabArgsFor(step));
  pane = tab.result.root_pane.pane_id;
  checkpoint('pane-created', { pane });
  const newPane = getHerdrPane(pane, { herdr });
  if (!newPane || newPane.workspaceId !== ws.workspace_id) throw new Error('新面板未通过身份核验');
  assertFresh(previous, newPane);
  if (newPane.client || newPane.sessionId) throw Error('新建面板已有客户端，未接管');
  checkpoint('pane-verified', { anchor: newPane });
  const namingHerdr = (...args) => {
    if (args[0] === 'agent' && args[1] === 'prompt') assertFresh(previous, getHerdrPane(pane, { herdr }));
    return herdr(...args);
  };
  const onBlocked = (prompt) => {
    log(`分发 ${project}/${name}：面板 ${pane} 停在启动提示（${prompt.label}），等人处理`);
    checkpoint(launch.stage, { blocked: prompt.label });
    notifyBlocked(herdr, { name, paneId: pane, prompt });
  };
  const named = await startNamedWindow({ name, kind: step.kind, account: step.accountId, anchor: newPane, herdr: namingHerdr, onBlocked,
    env: own.accountProfile ? { ...process.env, ...accountEnv(step.accountId) } : process.env,
    start: (nativeArgs) => herdrWithin(135000, 'agent', 'start', `dp-${Date.now().toString(36)}`, '--kind', step.kind,
      '--pane', pane, '--timeout', '120000', '--', ...nativeArgs, ...agentArgs()) });
  assertFresh(previous, named, true);
  // 认出身份就先记下：后面哪一步失败，开出来的临时窗口也还认得出
  if (temporary) createTemporaryWindows().write({ window: named, owner: parentIdentity, task });
  step.observed = nativeSettings(step.kind, step.accountId, named.sessionId);
  if (step.observed) {
    const normalized = String(step.observed.model).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
    const matches = ready?.matches?.(step.observed, step) ?? own.sameModel?.(step.observed, step, normalized) ?? step.observed.model === step.model;
    if (!matches || (step.observed.effort && step.effort && step.observed.effort !== step.effort)) {
      throw Error('启动参数与原生会话的模型或档位不一致，未投递任务');
    }
  }
  checkpoint('dual-named', { child: named, observed: step.observed || null });
  if (!sameWindow(parentIdentity, getHerdrPane(parent, { herdr }))) throw Error('启动任务前原主窗身份已变化');
  child = liveWindow(named);
  checkpoint('registered', { child });
  checkpoint('submitting-task');
  await settleStartup({ herdr, paneId: pane, onBlocked,
    check: () => {
      const live = getHerdrPane(pane, { herdr });
      if (!sameTerminal(child, live)) throw Error('任务投递前新窗口的会话已变');
      return live;
    },
    ready: (agent) => ['idle', 'done'].includes(agent.agent_status) && agent.interactive_ready === true });
  submitDispatchedPrompt({ identity: child, herdr, text: prompt,
    readAgent: () => exactHerdr('agent', 'get', pane)?.result?.agent });
  // 首句之前原生名只在内存。投过以后等会话记录写完，核名和首句，不重投。
  if (own.firstReceipt) {
    const failed = await awaitReadyProbe({ graceMs: 5000, interval: 250, check: () => {
      if (!sameTerminal(child, getHerdrPane(pane, { herdr }))) throw Error('投递后终端或会话已变');
      return own.firstReceipt(accountHome(step.accountId), child.sessionId, name, prompt) ? null : true;
    } });
    if (failed) throw Error('首句已提交，原生会话名或首句未回读到，保留窗口');
  }
  // 有的客户端发过第一次请求才看得出实际档位
  if (own.lateRuntime && step.effort && !step.observed?.effort) {
    step.observed = nativeSettings(step.kind, step.accountId, named.sessionId);
    if (step.observed?.effort && (step.observed.model !== step.model || step.observed.effort !== step.effort))
      throw Error('已收到任务，但实际模型或档位与启动请求不符，请核实原窗口');
  }
  checkpoint('task-confirmed', { observed: step.observed || null });
} catch (e) {
  log(`分发失败 ${project}/${name}（${agentLabel(step)}）：${e.message}`);
  log(`分发失败堆栈：${e.stack}`);   // 排查启动卡在哪一步，下一个窗口不用再加日志
  if (launch) {
    try { checkpoint(launch.stage, { error: e.message }); } catch {}
  }
  if (e.code === 'startup_blocked') die(1, `${e.message}\n任务还没投递，窗口保留。处理完提示后关掉这个空窗，用新的 request_id 重派。面板：${pane}。`);
  die(1, `${e.message}\n启动未确认。面板：${pane || '未核到'}。按 ${launchFile} 核对最后阶段和真实身份，不重送任务、不按标题关窗。`);
}
recordDispatched({ account: step.accountId, category, task, note: step.how || '独立窗口' }, (text) => { log(text); console.error(text); });
try {
  if (!sameWindow(parentIdentity, getHerdrPane(parent, { herdr }))) throw new Error('原窗口会话已换');
  child = liveWindow(child);
} catch (e) {
  try { checkpoint(launch.stage, { error: e.message }); } catch {}
  die(1, '任务已投递，但没能再核一遍窗口，不算开成。查 ' + launchFile + '：' + e.message);
}
function liveWindow(expected) {
  const live = getHerdrPane(pane, { herdr });
  if (!live?.sessionId || live.client !== step.kind) throw Error('没有核到新窗口的原生会话');
  if (!sameWindow(expected, live)) throw Error('新窗口的会话已换');
  return live;
}
const temp = RECEIPT + '.' + process.pid + '.tmp';
fs.writeFileSync(temp, JSON.stringify({ status: 'independent', monitor: null, task, owner: parentIdentity, name, workspace: ws.label, pane, session_id: child.sessionId,
  account: step.accountId, model: step.model, runtime: step.observed || null, effort: step.effort ?? null, skip_authorization: step.skip_authorization || null,
  ...(step.caution ? { caution: step.caution } : {}), dispatchedAt, independent: true, ...(temporary ? { temporary } : {}) }) + '\n', 'utf8');
fs.renameSync(temp, RECEIPT);
console.log(`独立窗口已开「${name}」：工作区 ${ws.label}，面板 ${pane}，${agentLabel(step)}；任务 ${task}`);
log(`独立窗口启动已核验 ${project}/${name}：面板 ${pane}，${agentLabel(step)}，任务 ${task}`);
