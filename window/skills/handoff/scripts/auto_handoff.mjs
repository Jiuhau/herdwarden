// 自动交接（Herdr 四端）：按号池额度优先续用当前号 → 在原标签页分面板 → 双命名启动
// → 发交接首句 → 确认投递 → 原窗停手，续窗核对接手后关闭原窗。
//
//   node auto_handoff.mjs --handoff <交接.md 绝对路径> --cwd <项目目录> [--category 类别] [--effort 档位] [--name 窗口名] [--kind 客户端] [--account 账号编号] [--model 模型] [--trust-cwd] [--dry-run]
//   --trust-cwd 只在用户本次亲自指定这个工作目录时加。
//   node auto_handoff.mjs resume --handoff <交接.md 绝对路径> --cwd <项目目录> --to-pane <面板> --to-session <原生会话> --to-terminal <终端> [--dry-run]
//   node auto_handoff.mjs withdraw   在旧窗里跑：撤回还没被接的交接；续窗接了又没了时撤掉登记，把后台任务转回来
//   node auto_handoff.mjs owed       哪些后台任务还欠着没移交（接手时调度连不上，巡查会自动补）
//   --kind/--account/--model 只在用户点名客户端、账号或模型时用；指定的额度不可用就停，不改选别家。
//
// 窗口名默认按当前会话名续号，取不到就读交接文件。子窗口同步改标签名并保留分发环境变量。
// 默认沿用原会话实际模型和档位；跨客户端只映射档位。
// 续窗停在启动提示上（信任文件夹等）就弹通知、有界等用户点完接着投；等满仍没点，两窗都留着，
// 原样重跑同一条命令（或 resume）接着用那个窗口，不另开。目录信任只在有依据时带到目标账号（lib/folder-trust.mjs）。
// 本窗口还有自己起的后台任务（后台命令、Monitor、挂机脚本等子进程）时不交接、退出码 3：
// 关面板会把它们一起杀掉。先让任务跑完、或改成独立启动，再交接。
import '../../../bin/herdr-real-entry.mjs';
import fs from 'node:fs';
import { verifyRelaySource } from '../../../lib/relay-launch.mjs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { agentOf, cleanEnv, labelOf, unsupported } from '../../../../src/agents/index.mjs';
import { nativeSessionSettings, handoffSettings } from './session-settings.mjs';
import { agyHandoffDelivery } from './agy-handoff.mjs';
import { HANDOFF_ROOT, getHerdrPane, paneIdentity, readWindowRegistration, removeWindowRegistration, sameTerminal, sameWindow, writeWindowRegistration } from '../../../bin/window-identity.mjs';
import { codexNamingPrompt, nameCurrentWindow, nativeReadback, normalizeWindowName, startNamedWindow } from '../../../bin/window-naming.mjs';
import { captureCursor, sessionLogFor, userTurnText } from '../../../bin/dispatch-native-evidence.mjs';
import { codexHandoffReceipt, hasExactCodexInput, nativeCodexStartupEvidence, submitSharedCodexHandoff, verifiedCodexComposer, verifiedSharedCodexEndpoint } from '../../../bin/codex-native-handoff.mjs';
import { createHandoffLinks } from './handoff-links.mjs';
import { sameSplit } from './leftover-panes.mjs';
import { cliWindow, createReportStore, inOnePass, probeWindow, runtimeHerdr } from '../../../hooks/dispatch-reports.mjs';
import { HANDOFF_CATEGORIES, selectHandoffAccount } from './handoff-pool.mjs';
import { createInspector, lastingProcesses, windowProcesses } from '../../../core/inspect.mjs';
import { POLICY } from '../../../core/close.mjs';
import { ownProcesses, windowsProcessTree } from '../../../core/processes.mjs';
import { clearNotice, notice } from '../../../lib/notices.mjs';
import { transferTasks } from '../../../bin/scheduler-transfer.mjs';
import { codexLocalFrame } from './codex-local-frame.mjs';
import { digest, openings, printed, reapSplits, reviewCode, reviewPrompt, successorClose, verifyOldInput } from './successor-close.mjs';
import { claudeSessionRoots } from '../../../bin/claude-accounts.mjs';
import { account as accountOf, accountEnv, accountHome, agyCacheDir, commonEfforts,
  sessionHome, sessionOwner } from '../../../bin/agents-registry.mjs';
import { carryTrust, describeTrust } from '../../../lib/folder-trust.mjs';
import { scriptArg } from '../../../lib/settings.mjs';
import { detectStartupPrompt, notifyBlocked, readScreen, pollDelay, settleStartup } from '../../../lib/startup-guard.mjs';
import { foreignAccount, launchedWith, liveSessionNames } from '../../../lib/resume-checks.mjs';
import { emptyPrompt, inspectEditor, readComposer, visibleScreen } from '../../../bin/dispatch-readiness.mjs';
import { promptPane } from '../../../core/program-text.mjs';
import { blankSession } from '../../../bin/blank-session.mjs';

const LEVELS = commonEfforts();
const LOG = path.join(os.homedir(), '.claude', 'auto-handoff.log');
const links = createHandoffLinks();

function arg(name, dflt = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : dflt;
}
const flag = (name) => process.argv.includes(`--${name}`);
function die(code, msg) {
  console.error(msg);
  process.exit(code);
}
function log(line) {
  if (flag('patrol-relay')) return;
  try { fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${line}\n`); } catch {}
}

// find 只读，后台任务也能查。
if (process.env.AGENT_TASK_ID && !['find', 'owed'].includes(process.argv[2]))
  die(3, '后台任务没有窗口，不走自动交接。把进度写进 AGENT_TASK_HANDOFF 指定的文件，最后一行单独写【续接】，然后结束这一轮。');

const HERDR = process.env.HERDR_BIN_PATH || (['find', 'owed'].includes(process.argv[2]) ? 'herdr' : null);
function herdr(...args) {
  const r = spawnSync(HERDR, args, { encoding: 'utf8', windowsHide: true, timeout: 135000 });
  const out = (r.stdout || '').trim();
  if (r.status !== 0) throw new Error(`herdr ${args.slice(0, 2).join(' ')} 失败：${(r.stderr || out || r.error?.message || `exit=${r.status}, signal=${r.signal}`).trim().slice(0, 400)}`);
  try { return JSON.parse(out); } catch { return out; }
}

// Native submission proves the turn started, without clicking through a dialog.
function promptAndConfirm(pane, text) {
  promptPane(herdr, pane, text, '--wait', '--until', 'working', '--timeout', '30000');
}

// 交接文件开头里反引号包着的值
function fromHandoff(text, re) {
  const m = text.split(/\r?\n/).slice(0, 40).join('\n').match(re);
  return m ? m[1].trim() : null;
}

function currentName(selfPane) {
  // 有自己一份改名记录的先用它，再看终端标题，最后看它登记过的会话名
  const own = source.naming?.current?.({ env: process.env, homeOf: (id) => sessionHome(sourceKind, id), cacheDir: agyCacheDir });
  if (own) return own;
  let pane;
  try { pane = herdr('pane', 'get', selfPane).result.pane; } catch {}
  const title = pane?.terminal_title_stripped?.trim();
  if (title && !/[<>＜＞]/.test(title)) return title;
  const { sessionEnv = [] } = agentOf(sourceKind), session = pane?.agent_session;
  const sid = session?.agent === sourceKind ? session.value : sessionEnv.map((key) => process.env[key]).find(Boolean);
  return source.naming?.registeredName?.(sid, { home: os.homedir(), roots: claudeSessionRoots }) ?? null;
}

function nextName(title) {
  const numbered = title.match(/^续(\d+)·(.+)$/);
  return numbered ? `续${Number(numbered[1]) + 1}·${numbered[2]}` : `续2·${title}`;
}

// 旧窗还在跑什么。和关窗用同一份进程检查，只是正在跑的这次调用不算。
// 本进程必须在旧面板的进程树里：不在就是认错了面板，不能当成「没有后台活」。
function busyChildren(raw) {
  let all = null;
  const list = roots => {
    all = null;
    for (let n = 0; n < 3 && !all; n++) all = windowsProcessTree(roots); // 机器忙时查一次可能超时
    if (!all) throw Error('旧窗的后台进程查不了（系统进程清单读不出来），过一会儿再交接');
    return all;
  };
  // 和关窗用同一套：隔一会儿两遍都在的才算
  const [{ found, failure }] = lastingProcesses([snapshot => windowProcesses(raw, original, { herdr, list: snapshot, own: !proof })], { list });
  if (failure) throw failure;
  if (!found) throw Error('旧窗的后台进程查不清（前台进程对不上），未交接');
  const own = ownProcesses(all);
  if (!proof && !found.roots.some(([pid]) => own.has(pid))) {
    // 对不上时把两边都写进报错，日志里才看得出是谁的进程树错位，不用再猜。
    const byPid = new Map(all.map(p => [p.ProcessId, p]));
    const show = pids => [...pids].slice(0, 12).map(p => `${p} ${byPid.get(p)?.Name || '未知'}`).join('、') || '空';
    throw Error(`当前工具进程不属于旧面板前台进程树（面板：${show(found.roots.map(([pid]) => pid))}；本进程祖先链：${show(own)}）`);
  }
  return found.workloads;
}

// ---------- 参数 ----------
if (['receive','accept'].includes(process.argv[2])) {
  try {
    const [, , operation, oldPane, ticket] = process.argv;
    if (process.argv.length !== (operation === 'receive' ? 4 : 5) ||
        operation === 'accept' && !/^[a-f0-9]{64}$/.test(ticket || ''))
      throw Error('receive 只填旧面板号；accept 须使用本次核对返回的完整命令');
    const result = await successorClose(links, operation, oldPane, ticket);
    await new Promise(resolve => process.stdout.write(printed(result)+'\n', resolve));
    if (result.state === 'closed') log('续窗确认旧面板退出 ' + result.pane);
    process.exit(0);
  } catch (e) { die(3, '续窗接手未完成：' + e.message); }
}
if (process.argv[2] === 'owed') {
  try {
    console.log(JSON.stringify(links.owed().map(({ pane, from, to, name, ids, at }) => ({ pane, from, to: to?.paneId, session: to?.sessionId, name, tasks: ids, since: new Date(at).toISOString() })), null, 2));
    process.exit(0);
  } catch (e) { die(2, e.message); }
}
if (process.argv[2] === 'withdraw') {
  let release;
  try {
    if (process.argv.length !== 3) throw Error('withdraw 不带参数，在发起交接的旧窗里跑');
    const me = cliWindow({ herdr });
    if (!me?.verified) throw Error(`原面板或会话身份未核验（${me?.reason || 'unknown'}）`);
    release = links.lock(me.paneId);
    if (links.claim(me)) log(`面板 ${me.paneId} 以前的窗口留下的交接登记归档了`);
    const link = links.read(me.paneId), request = links.review(me.paneId) || links.pending(me.paneId), to = (link ?? request)?.to;
    const position = to && probeWindow(to, herdr);
    if (link && position !== 'gone') throw Error(`续窗（面板 ${to.paneId}）已经接手，撤不回。要接着在这里干，让用户指定本窗接管它`);
    let result = { state: 'none', note: '本窗没有待接的交接，可以直接重新交接' };
    if (link) {
      const tasks = transferTasks({ from: to.sessionId, to: me.sessionId, toClient: me.client });
      links.revoke(me.paneId);
      result = { state: 'revoked', tasks, note: '续窗接手以后已经不在了，接手登记撤掉了，本窗接着干或重新交接都行。' + (tasks.state === 'moved' ? '' : '后台任务没转回来（' + tasks.reason + '），调度恢复后用「接管」接回来') };
    } else if (request) {
      links.settle(me.paneId);
      result = { state: 'withdrawn', successor: position === 'gone' ? null : to.paneId,
        note: '交接已撤回。' + (position === 'gone' ? '续窗已经不在了。' : `续窗（面板 ${to.paneId}）还开着，它再接手会被拒绝，用不着就把它关掉。`) + '重新交接会另开新窗' };
    }
    // 开出来过的续窗不再接着用，也不拦着重新交接
    const left = links.splits(me).filter(entry => entry.kind && !entry.withdrawn && sameSplit(entry, getHerdrPane(entry.paneId, { herdr }), me));
    for (const entry of left) links.updateSplit(me, { ...entry, withdrawn: true });
    if (result.state === 'none' && left.length) result = { state: 'withdrawn', successor: left[0].paneId,
      note: `上次没交接成留下的续窗（面板 ${left.map(entry => entry.paneId).join('、')}）不再接着用，用不着就关掉。重新交接会另开新窗` };
    clearNotice('handoff/' + me.paneId);
    log(`撤回交接 ${me.paneId}：${result.state}`);
    console.log(JSON.stringify(result, null, 2));
    release();
    process.exit(0);
  } catch (e) { release?.(); die(3, '没撤成：' + e.message); }
}
if (process.argv[2] === 'find') {
  try {
    const hits = links.find(process.argv[3]);
    if (/^w\w+:p\w+$/.test(process.argv[3]) && !links.read(process.argv[3])) {
      const review = links.review(process.argv[3]);
      if (review) hits.push({...review, state:'awaiting-acceptance'});
      else {
        const pending=links.pending(process.argv[3]);
        if (pending?.review) hits.push({...pending.review,state:'pending-delivery-unverified'});
      }
    }
    console.log(JSON.stringify(hits.map(link => ({ ...link, oldLive: probeWindow(link.from, herdr),
      successor: links.follow(link.from, w => probeWindow(w, herdr)) })), null, 2));
    process.exit(hits.length ? 0 : 1);
  } catch (e) { die(2, e.message); }
}
if (!HERDR || process.env.HERDR_ENV !== '1' || !process.env.HERDR_WORKSPACE_ID) die(2, '不在 herdr 面板里，没法自动开窗口；请他手动开新窗口读交接。');
let resume = process.argv[2] === 'resume';
let resumePane = arg('to-pane');
let resumeSession = arg('to-session');
let resumeTerminal = arg('to-terminal');
if (resume && (!/^w\w+:p\w+$/.test(resumePane || '') || !resumeTerminal)) {
  die(2, 'resume 必须提供原续窗的 --to-pane、--to-session 和 --to-terminal');
}
if (!resume && ['to-pane', 'to-session', 'to-terminal'].some(flag)) die(2, '续窗身份参数仅用于 resume');
const handoff = arg('handoff');
if (!handoff || !path.isAbsolute(handoff) || !fs.existsSync(handoff)) die(2, `交接文件不存在（要绝对路径）：${handoff}`);
const htext = fs.readFileSync(handoff, 'utf8');
if (['self-pane', 'skip-busy-check', 'no-close'].some(flag)) die(2, '自动交接由续窗确认后关闭原面板，不支持跳过保护或保留双面板。可用 --dry-run 预演。');
const selfPane = process.env.HERDR_PANE_ID;
if (!selfPane) die(2, '取不到本窗口的面板号。');
if (flag('confirmed-override')) die(7, '自动交接没有免确认参数；要换账号用 --account，客户端用 --kind，模型用 --model。');
const wantKind = arg('kind');
const wantModel = arg('model');
const wantAccount = arg('account');
if (resume && (flag('kind') || flag('model') || flag('account'))) die(2, 'resume 只使用原续窗，不选号或改模型');
if (flag('kind') && !wantKind) die(2, '--kind 后面要写客户端名');
if (flag('account') && !wantAccount) die(2, '--account 后面要写总登记里的账号编号');
if (flag('model') && !wantModel) die(2, '--model 后面要写模型名');
const proof = flag('patrol-relay') ? JSON.parse(fs.readFileSync(0, 'utf8')) : null;
const original = cliWindow({ herdr });
if (!original?.verified || original.paneId !== selfPane) die(3, `原面板或会话身份未核验（${original?.reason || 'unknown'}）`);
if (proof) {
  verifyRelaySource(proof, original, herdr);
  if (!wantAccount || !wantKind || resume) die(3, '额度接力必须有明确的目标账号');
}
const startedAt = Date.now();
const sourceKind = original.client;
const source = agentOf(sourceKind).window;
if (!source?.handoff) die(3, unsupported(sourceKind, '自动交接') + '，未交接，旧窗保留。');
// Read the original AGY runtime before model enumeration or other slow work
// can cause this invocation itself to be detached by the native run_command.
let idleChecked, launchCursor;
if (source.handoff.detaches) {
  try {
    const status = source.handoff.assertIdle({ env: process.env, sessionId: original.sessionId, cacheDir: agyCacheDir });
    if (status?.checkProcesses) {
      const raw = herdr('pane', 'get', selfPane)?.result?.pane;
      if (!sameTerminal(original, paneIdentity(raw)) || original.tabId !== raw.tab_id) throw Error('旧面板已换会话');
      const busy = busyChildren(raw);
      if (busy.length) throw Error('旧窗还有后台进程：' + busy.map(p => `${p.pid} ${p.name}`).join('、'));
    }
    launchCursor=captureCursor(original);
    if (!launchCursor && !flag('dry-run')) throw Error('旧窗口原生记录不明，不能核查交接期间新增输入');
    idleChecked=true;
  }
  catch(e) { if (!flag('dry-run')) die(3,e.message); idleChecked=e.message; }
}
const child = original.role === 'child';
const dispatchMainPane = process.env.DISPATCH_MAIN_PANE;
if ((process.env.DISPATCH_ROLE === 'child' && !child) || (child && (!original.task || !dispatchMainPane || dispatchMainPane === selfPane))) {
  die(3, '分发身份与当前面板不符，不能把当前面板当作受托子窗；未交接，旧面板保留。');
}
// 上次开出来还没收到首句的窗（分屏登记里记着）：还在就接着用，不另开。
// 按会话认，Herdr 重启后终端号变了也认得；撤回过的不接着用。
const sameAnchor = (live, entry) => sameSplit(entry, live, original);
// 面板号可能是接着别的窗口用的：登记里的会话不是本窗，就不是本窗的交接。
const ours = record => record && sameWindow(record.from, original) ? record : null;
const waitingPane = ours(links.pending(selfPane));
const splitRecords = waitingPane ? [] : links.splits(original).filter(entry => entry.kind && !entry.withdrawn).sort((x, y) => y.at - x.at);
// 换了交接文件就不接着用上次那个窗。
const sameHandoff = entry => Boolean(entry.handoff) && path.resolve(entry.handoff).toLowerCase() === path.resolve(handoff).toLowerCase();
// 停在启动提示上的 agy、Kimi 还没有会话编号，接着用本次留下的窗时不强求 --to-session。
const resumeRecord = resume ? splitRecords.find(entry => entry.paneId === resumePane) : null;
if (resume && !resumeSession && !resumeRecord) die(2, 'resume 必须提供原续窗的 --to-pane、--to-session 和 --to-terminal');
let reuse = null;
let restart = false; // 接着用的是客户端没起来的空终端：在里面直接起
// 客户端从没起来过、首句没投过、终端原封没动（分屏时给的环境变量还在）。
const bareSplit = (live, entry) => Boolean(live) && !live.client && !entry.sent && !entry.sessionId && live.terminalId === entry.terminalId;
let touched = false; // 续窗停过启动提示，用户动过它
if (resumeRecord) {
  const live = getHerdrPane(resumeRecord.paneId, { herdr });
  if (!sameAnchor(live, resumeRecord) || live.client !== resumeRecord.kind || live.terminalId !== resumeTerminal ||
      resumeSession && live.sessionId !== resumeSession) die(1, '续窗身份、工作区或原标签无法核验，未补投');
  reuse = resumeRecord;
  resume = false;
} else if (!resume && !waitingPane) {
  const seats = splitRecords.map(entry => ({ entry, live: getHerdrPane(entry.paneId, { herdr }) })).filter(({ entry, live }) => sameAnchor(live, entry));
  const alive = seats.filter(({ entry, live }) => live.client === entry.kind).map(({ entry }) => entry);
  reuse = alive.find(sameHandoff) ?? null;
  const uncertain = !reuse && seats.find(({ entry, live }) => entry.startRequested && !live.client && !entry.sessionId && sameHandoff(entry));
  if (uncertain) die(1, `面板 ${uncertain.entry.paneId} 已发过启动请求，结果不明。保留现场，不重复启动或另开。`);
  // 投过首句的窗在做另一份交接，不能再开第二个续窗。
  const started = !reuse && alive.find(entry => entry.sent);
  if (started) die(1, `上次的续窗（面板 ${started.paneId}）已经投过另一份交接的首句（${started.handoff}），不接着用也不另开。先看它做到哪，关掉它再交接。`);
  // 里面有字、有别的进程或认不准的不接着用，另开；接手成功后按收空窗那一份处理。
  for (const { entry, live } of reuse ? [] : seats.filter(({ entry, live }) => bareSplit(live, entry) && sameHandoff(entry))) {
    const seen = await createInspector({ herdr }).settle(live, { ...POLICY.leftover, ignore: ['focused'] });
    if (!seen.risks.length) { reuse = entry; restart = true; break; }
    log(`上次留下的空终端 ${entry.paneId} 不接着用：${seen.reasons.join('，')}`);
  }
} else if (waitingPane && !resume) {
  // 命名过、首句没送到的续窗还开着：能续投的直接走续投。
  const live = getHerdrPane(waitingPane.to.paneId, { herdr });
  if (live && sameTerminal(waitingPane.to, live) && agentOf(live.client).window?.handoff?.resumes && live.client === waitingPane.to.client) {
    resume = true;
    [resumePane, resumeSession, resumeTerminal] = [live.paneId, live.sessionId, live.terminalId];
  }
}
touched = Boolean(reuse?.touched);
// 别的窗口占着的名字：Claude 会把重名的新会话改掉，开完才发现就晚了。
function takenNames() {
  const names = liveSessionNames({ except: original.sessionId });
  try { for (const tab of herdr('tab', 'list').result.tabs) if (tab.tab_id !== original.tabId) names.add(tab.label); } catch {}
  try { for (const pane of herdr('pane', 'list').result.panes) if (pane.pane_id !== selfPane) names.add(pane.terminal_title_stripped); } catch {}
  return names;
}
const explicitName = arg('name');
const oldName = nativeReadback(original).title || currentName(selfPane) || (proof && '额度接力');
let name = reuse?.name || resume && waitingPane?.name || normalizeWindowName(explicitName || (oldName && nextName(oldName)) || fromHandoff(htext, /(?:请改名为|建议窗口名)\s*[：:]\s*`([^`\r\n]+)`/));
if (!name) die(2, '取不到完整的窗口名，请在交接文件开头写 `请改名为：` 加反引号，或用 --name 指定。');
if (!resume && !reuse) {
  const taken = takenNames();
  if (taken.has(name) && explicitName) die(2, `「${name}」已被另一个窗口占用，换一个 --name。未开窗。`);
  for (let i = 0; name && taken.has(name) && i < 50; i++) name = normalizeWindowName(nextName(name));
  if (!name || taken.has(name)) die(2, '续窗名一直被占用，用 --name 指定一个。未开窗。');
}
const explicitEffort = arg('effort')?.toLowerCase() || null;
const fallbackEffort = !proof && fromHandoff(htext, /建议思考程度\s*[：:]\s*`\s*([a-z]+)/i)?.toLowerCase() || null;
if (explicitEffort && !LEVELS.includes(explicitEffort)) die(2, `思考程度只能是 ${LEVELS.join('/')}：${explicitEffort}`);
if (!explicitEffort && fallbackEffort && !LEVELS.includes(fallbackEffort)) die(2, `思考程度只能是 ${LEVELS.join('/')}：${fallbackEffort}`);
const cwd = arg('cwd');
if (!cwd || !fs.existsSync(cwd)) die(2, `--cwd 目录不存在：${cwd}`);
const category = arg('category') || process.env.AI_POOL_CATEGORY || 'general';
if (!HANDOFF_CATEGORIES.has(category)) die(2, '无效号池类别');
let pick;
// 本窗是哪个账号，以会话记录所在目录为准；记录还没落盘才信派发时写的环境变量。
function sourceAccount() {
  return sessionOwner(sourceKind, original.sessionId)?.account ?? process.env.AI_POOL_ACCOUNT;
}
if (reuse) {
  if (wantKind && wantKind !== reuse.kind || wantAccount && wantAccount !== reuse.account || wantModel && wantModel !== reuse.model) {
    die(2, `上次开的续窗（面板 ${reuse.paneId}，账号 ${reuse.account}）还开着，要换客户端、账号或模型先关掉它。`);
  }
  if (path.resolve(reuse.cwd).toLowerCase() !== path.resolve(cwd).toLowerCase()) die(2, `上次开的续窗在 ${reuse.cwd}，和 --cwd 不一致。`);
  pick = { kind: reuse.kind, id: reuse.account };
}
try {
  if (reuse) {}
  else if (!resume) pick = selectHandoffAccount(sourceKind, category, { sourceAccount: sourceAccount(), targetKind: wantKind || undefined, targetAccount: wantAccount || undefined });
  else {
    const next = getHerdrPane(resumePane, { herdr });
    if (!next || next.sessionId !== resumeSession || next.terminalId !== resumeTerminal || next.tabId !== original.tabId ||
        next.workspaceId !== original.workspaceId || next.paneId === original.paneId) throw Error('续窗身份、工作区或原标签无法核验，未补投');
    const { resumes, sameAccount } = agentOf(next.client).window?.handoff ?? {};
    if (sameAccount) {
      const owner = sessionOwner(next.client, next.sessionId)?.account;
      if (sourceKind !== next.client || !owner || owner !== sourceAccount()) throw Error(`${labelOf(next.client)} 续窗不是原账号，未补投`);
      pick = { kind: next.client, id: owner };
    } else if (resumes) pick = { kind: next.client };
    else throw Error('没有本次交接留下的这个续窗记录，未补投');
  }
}
catch (e) { die(resume ? 1 : 7, e.message); }
const { kind: targetKind, id: account } = pick;
const target = agentOf(targetKind).window;
const info = nativeSessionSettings(sourceKind, original.sessionId);
let { model, effort } = reuse ?? handoffSettings(sourceKind, targetKind, info, { model: wantModel, effort: explicitEffort, fallbackEffort });
// 型号要换成它认的写法的，开窗前先换好，连启动参数一起给
let targetArgs = null, warning;
if (target.resolve && !resume && !reuse) {
  try {
    const accountArgs = accountOf(account).args;
    const inheritedEffort = sourceKind === targetKind && !wantModel && !explicitEffort && info.effort;
    ({ model, effort, args: targetArgs, warning } = await target.resolve(model, effort, { accountArgs }));
    if (inheritedEffort && effort !== inheritedEffort) throw Error(`目标 ${labelOf(targetKind)} 账号不支持原会话档位 ${inheritedEffort}`);
  }
  catch (e) { die(2, `${e.message}
未交接。`); }
}
async function requireSafeOldPane() {
  const raw = herdr('pane', 'get', selfPane)?.result?.pane;
  if (!sameTerminal(original, paneIdentity(raw)) || original.tabId !== raw.tab_id) throw Error('旧面板已换会话');
  if (source.handoff.detaches) {
    if (idleChecked!==true) throw Error(idleChecked);
    return;
  }
  const busy = busyChildren(raw);
  if (busy.length) throw Error('旧窗还有后台进程：' + busy.map(p => `${p.pid} ${p.name}`).join('、'));
}

const used = info.ctx ? `上一个窗口上下文到 ${Math.round(info.ctx / 10000)}万。` : '';
// Only an explicit header can select a state. Quoted history in the body is not a directive.
const headerLines = htext.replace(/^\uFEFF/, '').split(/\r?\n/, 12);
const headerEnd = headerLines.findIndex(line => /^(?:##\s|```)/.test(line));
const header = headerLines.slice(0, headerEnd < 0 ? headerLines.length : headerEnd);
const states = header.map(line => line.match(/^>\s*续窗状态[：:]\s*(接着做|待拍板|已完成)\s*$/)?.[1]).filter(Boolean);
if (new Set(states).size > 1) die(3, '交接文件的续窗状态冲突，请三选一。');
const state = states[0];
const standby = state === '已完成' || state === '待拍板';
const stateInstructions = {
  接着做: '续窗状态：接着做。直接继续已获授权的未完事项。',
  待拍板: '续窗状态：待拍板。第一条回复完整重新汇报待拍板事项：背景、选项、推荐和理由、需要用户回答什么，内容足够让用户不翻旧窗就能拍板。',
  已完成: '续窗状态：已完成。第一条回复用一两句汇报上一件的结果，然后等待用户新指令。',
};
const firstInstruction = '这是已授权的自动交接。无需确认接手。' +
  (stateInstructions[state] || '按交接实际事项判断：有已授权未完事项直接继续；待拍板则第一条回复完整重新汇报背景、选项、推荐和理由、需要用户回答什么；已完成则第一条回复用一两句汇报上一件的结果。') +
  '已交付的不重做，待批准事项仍等用户决定，交接不等于批准。';
const heads = openings({ name, handoff, from: { paneId: selfPane } });
const first = combined => heads[0] + used +
  (combined ? '按下文并行接手和命名。' : '先读 handoff-receive 接手入口。双命名已核验，不再改名。') +
  firstInstruction +
  (child ? '子窗只按原分发要求回报，不单独重复发换名消息。' : '原窗有台账则按接手入口续管，先核对交接期间的回报原件和监控。') +
  (target.handoff.shared && !standby ? codexLocalFrame(category, cwd, htext) : '');
// 本窗口的任务清单不会跟到新窗口：没做完的抄进首句，让新窗口原样重建
const openTasks = () => source.handoff.openTasks?.({ env: process.env, homeOf: (id) => sessionHome(sourceKind, id), dryRun: flag('dry-run') }) ?? [];
let tasks;
try { tasks = openTasks(); } catch { die(3, '无法可靠读取旧窗口计划，先不交接；请确认 transcript 的 update_steps 可解析。'); }
const formatPlainTasks = (list) => list.map((t, i) => {
  const title = t.title || t.subject;
  const st = t.status === 'in_progress' ? '进行中' : '待做';
  const desc = t.description ? ` —— ${t.description.replace(/\s+/g, ' ').slice(0, 200)}` : '';
  return `${i + 1}. [${st}] ${title}${desc}`;
}).join('；');
const taskText = standby || !tasks.length ? ''
  : target.handoff.taskText?.(tasks, formatPlainTasks(tasks), sourceKind === targetKind)
    ?? ` 旧窗口未完成计划 ${tasks.length} 条（请接续完成）：${formatPlainTasks(tasks)}`;
const firstAll = (combined = false) => first(combined) + taskText + (target.handoffByTool
  ? ' 注意：先调用 agent_control.tasks（旧连接用 agent_tasks.tasks） 读取本次交接正文并验证本窗身份，必须在 functions.exec 单独执行 ' +
    'text((await (tools.mcp__agent_control__tasks || tools.mcp__agent_tasks__tasks)({handoff_from:"' + selfPane + '"})).content[0].text) ，完整输出（预算至少 30000 tokens）。' +
    '这一步成功才接手。失败就停止并说明，旧窗会保留。'
  : '');
const launchArgs = reuse ? reuse.launchArgs : targetArgs ?? target.args?.({ model, effort, flag: '--model' }) ?? null;
const splitArgs = ['pane', 'split', selfPane, '--direction', 'right', '--no-focus', '--cwd', cwd];
const childToken = child ? original.registration.token : '';
for (const key of ['DISPATCH_ROLE', 'DISPATCH_MAIN', 'DISPATCH_MAIN_PANE', 'DISPATCH_REPORTS', 'AI_POOL_TASK']) {
  const value = key === 'DISPATCH_ROLE' && original.role === 'main' ? 'main' : child ? process.env[key] ?? '' : '';
  splitArgs.push('--env', `${key}=${value}`);
}
splitArgs.push('--env', `DISPATCH_TOKEN=${childToken}`, '--env', 'DISPATCH_RESULT_FILE=');
splitArgs.push('--env', `AI_POOL_ACCOUNT=${account}`, '--env', `AI_POOL_CATEGORY=${category}`);
// 同一家可能有几个号，续窗按选中的账号写死目录，不靠继承。
const targetEnv = accountEnv(account);
if (target.handoff.effortByModel && !reuse) {
  const efforts = effort ? target.effortsOf(accountHome(account), model) : null;
  if (effort && !efforts?.includes(effort)) {
    if (explicitEffort || (sourceKind === targetKind && info.effort && efforts?.length))
      die(2, `目标 ${labelOf(targetKind)} 模型未声明该档位，保留原窗口。`);
    effort = null;
  }
  Object.assign(targetEnv, target.launchEnv(effort));
}
for (const [key, value] of Object.entries(targetEnv)) splitArgs.push('--env', `${key}=${value}`);
for (const key of Object.keys(cleanEnv())) if (!(key in targetEnv)) splitArgs.push('--env', `${key}=`);

if (target.handoff.launchEnv) {
  try {
    const env = target.handoff.launchEnv(accountOf(account));
    for (const [key, value] of Object.entries(env)) splitArgs.push('--env', `${key}=${value}`);
  } catch (error) { die(3, error.message); }
}
const parentAnchor = original.registration?.parent;
function ownLedgers() {
  if (child) return [];
  const inherited = links.find(original.sessionId).filter(edge => sameWindow(edge.to, original))
    .flatMap(edge => Array.isArray(edge.ledgers) ? edge.ledgers : []);
  const text = htext.split(/\r?\n/).filter(line => /台账/.test(line));
  const mentioned = text.flatMap(line => [...line.matchAll(/`([^`\r\n]*台账\.md)`/g)].map(hit => hit[1]));
  const reports = createReportStore();
  const ownPublic = inOnePass(reports, () => reports.tasks().map(task => reports.binding(task))
    .filter(b => b?.ledger && sameWindow(reports.ownerOf(b), original)).map(b => b.ledger));
  const known = [...inherited, ...mentioned, ...ownPublic].filter(f => path.isAbsolute(f) && fs.existsSync(f));
  if (!known.length && oldName && fs.existsSync(HANDOFF_ROOT)) {
    for (const project of fs.readdirSync(HANDOFF_ROOT, { withFileTypes: true })) {
      if (!project.isDirectory() || project.name.startsWith('.') && project.name !== '.agents') continue;
      const dir = path.join(HANDOFF_ROOT, project.name);
      for (const folder of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!folder.isDirectory()) continue;
        const book = path.join(dir, folder.name, '台账.md');
        if (!fs.existsSync(book)) continue;
        const header = fs.readFileSync(book, 'utf8').split(/\r?\n/, 1)[0];
        if (header === `# 台账（主窗口：${oldName}）`) known.push(book);
      }
    }
  }
  return [...new Set(known)];
}
if (flag('dry-run') && !resume) {
  // 预演也要跑旧面板那道检查，否则预演过了真跑还是会被它拦下。只报结果，不改退出码。
  let oldPane = 'ok';
  try { await requireSafeOldPane(); } catch (e) { oldPane = String(e.message); }
  const trust = reuse ? null : carryTrust({ kind: targetKind, accountId: account, dir: cwd, userDirs: flag('trust-cwd') ? [cwd] : [], write: false });
  // 接着用上次的窗时，预演同样要报它现在能不能投。
  const reuseProblem = !reuse || reuse.sent || restart ? null : occupiedReason(getHerdrPane(reuse.paneId, { herdr }));
  console.log(JSON.stringify({ dryRun: true, oldPane, sourceKind, targetKind, account, name, model, effort, cwd, trust, reuse: reuse?.paneId ?? null, reuseProblem,
    closePane: selfPane, closedBy: 'successor-after-acceptance', splitArgs: splitArgs.map(a => a.startsWith('DISPATCH_TOKEN=') ? 'DISPATCH_TOKEN=[redacted]' : a),
    naming: 'startNamedWindow', warning, launchArgs, first: firstAll() }, null, 1));
  process.exit(0);
}

let newPane = null;
let recoveryTarget = null;
let splitAnchor, codexCursor, launchUnconfirmed = false;
let opened = reuse;              // 本次开出来、还没交接成功的面板记录
const profile = target.accountProfile ? { ...process.env, ...targetEnv } : process.env;

// 对话过的会话，屏上的提示字样是正文，不是启动提示。
function talked(paneId) {
  const w = getHerdrPane(paneId, { herdr });
  return Boolean(w?.sessionId) && blankSession(w) === 'used';
}

// 接着用上次留下的窗之前，看它此刻空不空；标准同接手后收空窗。返回 null 或原因。
function occupiedReason(window) {
  try {
    if (!window?.client) return '客户端身份无法核实'; // 客户端退了，只剩命令行
    if (detectStartupPrompt(readScreen(herdr, window.paneId)) && !talked(window.paneId)) return '停在启动提示上';
    // 等过启动提示的窗，用户多半点完还停在上面：不看焦点，身份、输入框、没对话过照查。
    const seen = createInspector({ herdr }).look(window, { ...POLICY.leftover, ignore: touched ? ['focused'] : [] });
    return seen.reasons.join('，') || null;
  } catch (e) { return e.message; }
}

// 本次分出来的空窗交给接手后收窗的那套：没对话过、输入框为空、没后台进程、没被聚焦才关。
async function cleanEmptySplit() {
  if (!splitAnchor || resume || touched || links.read(selfPane)) return false;
  // 投过首句的窗留着补投；走共享服务的核得清投没投到，照样收。
  if (submittingTask && !target.handoff.shared) return false;
  const live = getHerdrPane(newPane, { herdr });
  const old = getHerdrPane(selfPane, { herdr });
  if (!live || live.terminalId !== splitAnchor.terminalId || live.tabId !== original.tabId ||
      live.workspaceId !== original.workspaceId || live.paneId === selfPane || !sameTerminal(original, old) ||
      old.tabId !== live.tabId) throw Error('分屏身份变化');
  if (recoveryTarget && live.sessionId && !sameTerminal(recoveryTarget, live)) return false;
  const others = links.splits(original).map(entry => entry.paneId).filter(id => id !== newPane);
  // 收窗那套靠错误码认“面板已经不在”，本脚本的 herdr() 只带文字。
  const outcome = await reapSplits({ links, from: original, keep: [selfPane, ...others], herdr: runtimeHerdr(), wait: sleep });
  if (!outcome?.closed.includes(newPane)) {
    if (outcome?.kept.length) log('空白续窗保留 ' + newPane + '：' + outcome.kept[0].reason);
    return false;
  }
  if (links.pending(selfPane)?.to.terminalId === splitAnchor.terminalId) links.clearPending(selfPane);
  log('已清理本次空白续窗 ' + newPane);
  return true;
}
let submittingTask = false;
let unlock;
function resumeTarget(from) {
  const next = getHerdrPane(resumePane, { herdr });
  if (!next || next.client !== targetKind || next.paneId === from.paneId || next.tabId !== from.tabId ||
      next.workspaceId !== from.workspaceId || next.sessionId !== resumeSession || next.sessionId === from.sessionId ||
      next.terminalId !== resumeTerminal || next.terminalId === from.terminalId) {
    throw Error('续窗身份、工作区或原标签无法核验，未补投');
  }
  return next;
}

try {
  if (!flag('dry-run')) {
    unlock = links.lock(selfPane);
    if (links.claim(original)) log(`面板 ${selfPane} 以前的窗口留下的交接登记归档了`);
  }
  const took = links.linkOf(original), offered = ours(links.review(selfPane));
  if (took && probeWindow(took.to, herdr) === 'gone') throw Error(`续窗接手以后已经不在了。先运行 node ${scriptArg('skills/handoff/scripts/auto_handoff.mjs')} withdraw 撤掉登记，再重新交接`);
  if (took) throw Error('续窗已经接手，本窗停手，勿重复续接');
  if (offered) {
    // 续窗没接手就没了：作废，照常重新交接
    if (probeWindow(offered.to, herdr) !== 'gone')
      throw Error('旧面板已投递续窗，正等它接手，勿重复续接。要作废就先运行 withdraw');
    if (!flag('dry-run')) links.settle(selfPane);
  }
  let pending = ours(links.pending(selfPane));
  if (!resume && pending) {
    if (probeWindow(pending.to, herdr) !== 'gone') throw Error('旧面板已有待续投的交接，请用 resume，勿重复开窗');
    if (!flag('dry-run')) links.clearPending(selfPane);
    pending = null;
  }
  if (resume && !pending?.review) throw Error('没有这个续窗的续投记录，未补投。关掉它，重新交接');
  if (!flag('dry-run')) await requireSafeOldPane();
  const from = getHerdrPane(selfPane, { herdr });
  if (!sameTerminal(from, original) || from.tabId !== original.tabId) throw Error('旧窗在分屏前换身份或标签');
  const ledgers = ownLedgers();
  const cursor = proof ? proof.cursor : source.handoff.detaches ? launchCursor : captureCursor(from);
  if (proof) {
    verifyRelaySource(proof, original, herdr);
    verifyOldInput({ from, cursor });
  }
  if (!cursor && !flag('dry-run')) throw Error('旧窗口原生记录不明，不能核查交接期间新增输入');
  if (source.handoff.detaches && !flag('dry-run')) verifyOldInput({from,cursor});
  const focused = herdr('pane','get',selfPane).result.pane.focused === true;
  let combined = Boolean(pending?.review?.combinedNaming);
  let codexNativeStartupPrompt = null;
  let to;
  const onBlocked = prompt => {
    launchUnconfirmed = false; // 已经看见客户端提示，处理完可复用。
    touched = true;
    if (opened) links.updateSplit(original, opened = { ...opened, touched: true });
    log(`续窗停在启动提示（${prompt.label}），等人处理：${newPane}`);
    console.log(`续窗（面板 ${newPane}）停在「${prompt.label}」提示，已弹通知，等用户处理。若本命令被超时打断：处理完提示后原样重跑同一条交接命令，会接着用这个窗口补投，不另开。`);
    notifyBlocked(herdr, { name, paneId: newPane, prompt });
  };
  if (resume) {
    to = resumeTarget(from);
    newPane = to.paneId;
  } else {
    let anchor, delivered = null;
    if (!reuse) {
      const trust = carryTrust({ kind: targetKind, accountId: account, dir: cwd, userDirs: flag('trust-cwd') ? [cwd] : [] });
      log(`${describeTrust(trust)}：${trust.dir}（${account}）`);
      const { pane } = herdr(...splitArgs).result;
      newPane = pane.pane_id;
      // 分出来就登记：这次交接不成的话，以后接手成功的续窗按这条把空窗收掉。
      try { opened = links.recordSplit(from, pane, { kind: targetKind, account, model, effort, name, cwd, launchArgs, handoff }); }
      catch (e) { log('分屏登记失败 ' + newPane + '：' + e.message); }
      anchor = getHerdrPane(newPane, { herdr });
      if (!anchor || anchor.tabId !== from.tabId || anchor.workspaceId !== from.workspaceId) throw Error('续窗未处于原标签');
      if (anchor.terminalId !== pane.terminal_id || anchor.paneId === selfPane || anchor.client) throw Error('分屏身份异常');
    } else {
      newPane = reuse.paneId;
      const raw = herdr('pane', 'get', newPane)?.result?.pane;
      anchor = paneIdentity(raw);
      if (!sameAnchor(anchor, reuse) || anchor.tabId !== from.tabId || (restart ? anchor.client : anchor.client !== targetKind)) throw Error('续窗身份、工作区或原标签无法核验，未补投');
      const shownCwd = raw?.cwd;
      if (!shownCwd || path.resolve(shownCwd).toLowerCase() !== path.resolve(cwd).toLowerCase()) throw Error(`续窗不在 --cwd 指定的目录：续窗 ${shownCwd}，未补投`);
      if (restart) {
        const trust = carryTrust({ kind: targetKind, accountId: account, dir: cwd, userDirs: flag('trust-cwd') ? [cwd] : [] });
        log(`${describeTrust(trust)}：${trust.dir}（${account}）`);
      }
    }
    splitAnchor = anchor;
    if (reuse && !restart) {
      // 首句投过的只核回执，不看屏幕。
      if (!reuse.sent) await settleStartup({ herdr, paneId: newPane, onBlocked, talked: () => talked(newPane),
        check: () => {
          const live = getHerdrPane(newPane, { herdr });
          if (!sameAnchor(live, reuse)) throw Error('续窗身份或终端已变化');
          return live;
        },
        ready: agent => target.handoff.shared || ['idle', 'done'].includes(agent.agent_status) && agent.interactive_ready === true });
      const live = getHerdrPane(newPane, { herdr });
      if (foreignAccount(targetKind, live.sessionId, account)) throw Error('续窗会话记在别的账号下，未补投');
      if (reuse.sent) {
        const file = live.sessionId && sessionLogFor(live, profile);
        const received = file && fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
          .some(line => userTurnText(live.client, JSON.parse(line), { delivered: true }) === reuse.text);
        if (!received) throw Error('上次已经投过首句但读不到回执，不重投');
        delivered = live;
      } else {
        const why = occupiedReason(live);
        if (why) throw Error(`续窗${why}，未补投；不想接着用就先关掉它再交接`);
        const actual = live.sessionId ? nativeSessionSettings(targetKind, live.sessionId) : {};
        const plain = value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
        const matches = actual.model
          ? (!model || plain(actual.model).includes(plain(model)) || plain(model).includes(plain(actual.model))) && (!effort || !actual.effort || actual.effort === effort)
          : launchedWith(herdr, newPane, launchArgs, targetKind);
        if (!matches) throw Error('续窗的模型或档位核不上，未补投');
      }
    }
    to = delivered || await startNamedWindow({ name, kind: targetKind, account, anchor, herdr, initialCodexName: true,
      ...(!reuse && !resume && { onCombinedNaming: () => { combined = true; } }),
      env: profile, ...(target.handoff.readyGraceMs ? { readyGraceMs: target.handoff.readyGraceMs } : {}), onBlocked,
      onCodexNativeReady: prompt => { codexNativeStartupPrompt = prompt; },
      start: reuse && !restart ? null : (nativeArgs, initialPrompt) => {
        if (!opened) throw Error('分屏未登记，无法防止重复启动');
        links.updateSplit(original, opened = { ...opened, startRequested: true });
        launchUnconfirmed = true;
        herdr('agent', 'start', `ho-${Date.now().toString(36)}`, '--kind', targetKind,
          '--pane', newPane, '--timeout', initialPrompt ? '30000' : '120000', '--', ...nativeArgs, ...launchArgs, ...(initialPrompt ? ['--', initialPrompt] : []));
        launchUnconfirmed = false;
      } });
  }
  if (combined && account && foreignAccount(targetKind, to.sessionId, account)) throw Error('续窗会话记在别的账号下，未投递');
  if (opened && to.sessionId) links.updateSplit(original, opened = { ...opened, sessionId: to.sessionId }); // 之后按会话认它
  if (target.handoff.transcript) recoveryTarget = to;
  const check = () => {
    const old = getHerdrPane(selfPane, { herdr }), next = getHerdrPane(newPane, { herdr });
    if (!sameTerminal(from, old) || !sameTerminal(to, next) || old.tabId !== to.tabId || next.tabId !== to.tabId) throw Error('会话、终端或原标签已变化');
  };
  const verifyName = async (mode = 'verify') => {
    check();
    const named = await nameCurrentWindow(name, { herdr, env: profile, mode,
      identify: () => ({ ...to, verified: true, herdr: true }) });
    if (!named.complete) throw Error('续窗双命名回读不一致，原面板不关闭');
    check();
  };
  const rounds = target.handoff.transcript ? agyHandoffDelivery({ to, name, herdr, check, combined, fresh: !resume }) : null;
  const sentBefore = !resume && reuse?.sent ? reuse : null;
  const review = pending?.review || sentBefore?.review || { from, to, role:original.role, handoff, name, task:original.task, ledgers,
    startedAt, cursor, focused, ...(combined && {combinedNaming:true}), bodyHash:digest(htext) };
  if (!sameTerminal(review.from,from) || !sameTerminal(review.to,to) || review.bodyHash!==digest(htext))
    throw Error('交接待办与本次身份或正文不符');
  // 旧版发起的，那一句的说法和现在不一样：校验码对得上就照原来那句投、照原来那句核
  const saidBefore = pending?.text ?? sentBefore?.text;
  let taskFirst = typeof saidBefore === 'string' && [firstAll(combined), heads[1]].some(head => saidBefore.startsWith(head)) && saidBefore.endsWith(reviewCode(review))
    ? saidBefore : firstAll(combined) + reviewPrompt(review);
  let received = Boolean(sentBefore);
  // 面板号是接着别的窗口用的，那个会话留下的登记不算这个续窗的
  const registered = readWindowRegistration(to.paneId);
  const existing = registered && sameWindow(registered.window, to) ? registered : null;
  if (existing && (existing.role !== original.role ||
      (child && (!sameWindow(existing.parent, parentAnchor) || existing.task !== original.task || existing.token !== childToken)))) {
    throw Error('续窗已有不相符的任务登记，未投递');
  }
  if (resume && target.handoff.shared) {
    const pane = herdr('pane', 'get', to.paneId)?.result?.pane;
    if (!pane?.cwd || path.resolve(pane.cwd).toLowerCase() !== path.resolve(cwd).toLowerCase()) throw Error('Codex 续窗目录不一致');
    const settings = nativeSessionSettings(targetKind, to.sessionId);
    if ((info.model && settings.model !== info.model) || (info.effort && settings.effort !== info.effort)) throw Error('Codex 续窗模型或档位与原窗不一致');
    const startup = codexNamingPrompt(name);
    const evidence = nativeCodexStartupEvidence(to, startup, { env: profile });
    let reason;
    if (!evidence || nativeReadback(to, profile).title !== name ||
        !verifiedCodexComposer(to, { herdr, expectedPrompt: startup, env: profile, onFailure: why => { reason = why; } }) ||
        !verifiedSharedCodexEndpoint(to, { herdr, env: profile })) throw Error('Codex 续窗命名、空输入或共享会话无法核验，未补投' + (reason ? '：' + reason : ''));
    if (!sameTerminal(pending.from, from) || !sameTerminal(pending.to, to) || pending.name !== name ||
        path.resolve(pending.handoff).toLowerCase() !== path.resolve(handoff).toLowerCase() || pending.text !== taskFirst)
      throw Error('Codex 原交接待办与续投参数不一致');
    if (flag('dry-run')) {
      console.log(JSON.stringify({ dryRun: true, from, to, handoff, name, nativeReady: true }));
      process.exit(0);
    }
    codexNativeStartupPrompt = startup;
    recoveryTarget = to;
    await verifyName('existing');
  } else if (resume) {
    const agent = rounds.agent();
    const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' &&
      path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    // 续窗是用 --cwd 开出来的，必须落在那个目录。旧窗自己在哪个目录不限：
    // 评估、调研一类的窗口常在临时目录干活，开窗时才切到项目目录，身份由同标签、同终端、同会话的检查把关。
    if (!samePath(agent.cwd, cwd)) {
      throw Error(`续窗不在 --cwd 指定的目录：续窗 ${agent.cwd}，--cwd ${cwd}`);
    }
    const { messages } = rounds.history();
    if (!sameTerminal(pending.from, from) || !sameTerminal(pending.to, to) ||
        pending.to.tabId !== to.tabId || pending.name !== name || !samePath(pending.handoff, handoff) ||
        typeof pending.text !== 'string' || !heads.some(head => pending.text.startsWith(head)) || !pending.text.endsWith(reviewCode(review)))
      throw Error('续投参数与原交接待办不符');
    taskFirst = pending.text;
    if (messages.length && (messages.length!==1 || messages[0] !== taskFirst)) throw Error('续窗已有不同或后续用户输入，未补投');
    received = messages.length > 0;
    if (agent.focused !== false) throw Error('续窗正被聚焦，未补投');
    const label = herdr('tab', 'get', to.tabId)?.result?.tab?.label;
    if ((!combined && nativeReadback(to, profile).title !== name) || (label !== name && label !== oldName)) {
      throw Error('续窗原生名或共享标签已被改动，未补投');
    }
    if (!received) rounds.ready();
    if (flag('dry-run')) {
      console.log(JSON.stringify({ dryRun: true, from, to, handoff, name, received, wouldRepairTab: !combined && label !== name }, null, 2));
      process.exit(0);
    }
    submittingTask = true; // a previous invocation might already have delivered
    if (!combined) await verifyName('existing');
  } else if (rounds) {
    links.savePending({ from, to, handoff, name, review, text: taskFirst, startedAt });
    submittingTask = true; // preserve the named pane for resume on preflight failure
  } else if (target.handoff.shared) {
    codexNativeStartupPrompt ||= codexNamingPrompt(name);
    recoveryTarget = to;
    links.savePending({ from, to, handoff, name, review, text: taskFirst, startedAt });
  }
  // A detaching client can move this very invocation into its native background
  // task list while we await startup. The pre-launch check was strict. Do not subtract
  // any opaque task count: the receiver must prove zero after sender exit.
  if (source.handoff.detaches && !proof) verifyOldInput(review);
  else await requireSafeOldPane();
  check();
  if (registered && !existing) removeWindowRegistration(registered);
  if (child) writeWindowRegistration({ role: 'child', window: to, parent: parentAnchor, task: original.task, token: childToken, exclusive: true });
  else if (original.role === 'main' && !existing) writeWindowRegistration({ role: 'main', window: to, exclusive: true });
  if (target.handoffByTool) {
    codexCursor = captureCursor(to, profile);
    if (!codexCursor) throw Error('续窗原生会话记录不可读');
  }
  submittingTask = true;
  if (!received) {
    if (rounds) {
      await settleStartup({ herdr, paneId: newPane, check: () => { check(); return to; }, onBlocked,
        ready: agent => ['idle', 'done'].includes(agent.agent_status) && agent.interactive_ready === true });
      await rounds.submit(taskFirst, touched ? { allowFocused: true } : {});
    }
    else if (codexNativeStartupPrompt) {
      check();
      const composer = (window, options) => verifiedCodexComposer(window, { ...options, allowFocused: touched });
      let reason;
      if (!composer(to, { herdr, expectedPrompt: codexNativeStartupPrompt, env: profile, onFailure: why => { reason = why; } }))
        throw Error('Codex 原生命名轮或可输入状态已变化，未投递交接' + (reason ? '：' + reason : ''));
      if (verifiedSharedCodexEndpoint(to, { herdr, env: profile })) {
        await submitSharedCodexHandoff(to, codexNativeStartupPrompt, taskFirst, { herdr, env: profile, check, settings:{model,effort}, ready: composer });
      } else {
        const cursor = captureCursor(to, profile);
        if (!cursor) throw Error('Codex 续窗原生会话记录无法读取，未投递交接');
        // The normal agent prompt API submits once; confirm exact native receipt
        // instead of waiting for the same Herdr working transition that was missed.
        let failure = null;
        try { promptPane(herdr, newPane, taskFirst); }
        catch (error) { failure = error; }
        const deadline = Date.now() + (failure ? 5000 : 60_000);
        for (;;) {
          check();
          if (hasExactCodexInput(cursor, taskFirst)) break;
          if (Date.now() >= deadline) throw failure || Error('Codex 原生会话未确认交接首句，原面板保留');
          await sleep(500);
        }
      }
      log(`Codex 原生确认交接首句：${newPane}/${to.sessionId}`);
    }
    else {
      // 提示还在时发话会替用户按回车。
      await settleStartup({ herdr, paneId: newPane, check: () => { check(); return to; }, onBlocked, talked: () => talked(newPane),
        ready: agent => ['idle', 'done'].includes(agent.agent_status) && agent.interactive_ready === true });
      if ((touched || target.naming.checkComposer) && (blankSession(to) === 'used' || !emptyPrompt(targetKind, readComposer(targetKind, newPane)))) {
        throw Error('续窗里已经有别的输入，未投递');
      }
      if (opened) links.updateSplit(original, opened = { ...opened, sent: true, text: taskFirst, review });
      promptAndConfirm(newPane, taskFirst);
    }
  }
  if (target.handoffByTool) {
    const expected = {from:selfPane, pane:newPane, sessionId:to.sessionId, body:htext};
    const deadline = Date.now() + 180_000;
    while (!codexHandoffReceipt(codexCursor, taskFirst, expected)) {
      if (Date.now() >= deadline) throw Error('未核到续窗 agent_tasks 查询成功并读回交接正文');
      check();
      await sleep(pollDelay(Date.now() - (deadline - 180_000)));
    }
    const actual = nativeSessionSettings(targetKind, to.sessionId, {file:codexCursor.file});
    if ((model && actual.model !== model) || (effort && actual.effort !== effort))
      throw Error('续窗实际模型或档位不匹配');
    log('已核到 agent_tasks 本窗身份和交接正文 ' + newPane + '/' + to.sessionId + ' ' + actual.model + ' ' + actual.effort);
  }
  if (source.handoff.detaches && !proof) verifyOldInput(review);
  else if (rounds || codexNativeStartupPrompt) await requireSafeOldPane();
  if (combined) check(); // 续窗首轮执行命名，accept 在移交前和关窗前核对双名
  else await verifyName();
  // 待投递记录清理后，接手方仍能核对原生首句的每个字符。
  links.offer(rounds ? { ...review, receiptHash: digest(taskFirst) } : review);
  clearNotice('handoff/' + selfPane); // 上一次没交成的告知
  clearNotice('startup/' + newPane);
  if (rounds || codexNativeStartupPrompt) links.clearPending(selfPane);
  unlock();
  unlock = null;
  log(`待续窗接手 ${name}：旧面板 ${from.paneId}/${from.sessionId} → 新面板 ${to.paneId}/${to.sessionId}，${handoff}`);
  if (warning) console.log(warning);
  console.log('续窗已收到交接，等待续窗核对并接手。原窗现在停止业务、结束本轮并保持空闲，勿再次发起交接或自行关窗。');
} catch (e) {
  let cleaned = false;
  try { if (!e.keepPane && !launchUnconfirmed) cleaned = await cleanEmptySplit(); }
  catch (failure) { log('空白续窗核验失败 ' + newPane + '：' + failure.message); }
  // Before any task can have been submitted, preserve the old window's name
  // through the same verified entry. Never rename an unidentified or moved tab.
  if (!resume && newPane && (!submittingTask || cleaned) && oldName) {
    try {
      const old = getHerdrPane(selfPane, { herdr });
      if (sameWindow(original, old) && old.tabId === original.tabId && nativeReadback(original).title === oldName &&
          herdr('tab', 'get', old.tabId).result.tab.label === name) await nameCurrentWindow(oldName, { herdr, identify: () => original });
    } catch {}
  }
  const kept = !cleaned && !resume && newPane && opened?.paneId === newPane;
  if (newPane && !cleaned && !flag('dry-run')) notice('handoff/' + selfPane, { kind: 'handoff-failed', window: original, name: oldName || name, details: { oldName, nextName: name, newPane, reason: e.message },
    text: `旧窗${oldName ? `「${oldName}」` : ''}（面板 ${selfPane}）开出了续窗「${name}」（面板 ${newPane}），没交接成：${e.message}。两个窗口都留着，活还在旧窗里。${launchUnconfirmed ? "启动结果未确认，先核实状态，不重复启动。" : "到旧窗说一句「接着交接」会用原来那个续窗补投；不想交接就让它撤回。"}` });
  unlock?.();
  log(`失败 ${name}：${e.message}（交接累计 ${Date.now() - startedAt}ms）`);
  const resumeHint = !cleaned && recoveryTarget && submittingTask && target.handoff.transcript
    ? `\n原窗可用 resume --to-pane ${recoveryTarget.paneId} --to-session ${recoveryTarget.sessionId} --to-terminal ${recoveryTarget.terminalId}，附原 --handoff 与 --cwd，先加 --dry-run。`
    : '';
  const keptHint = kept && launchUnconfirmed
    ? '\n启动结果未确认，已保留面板。先核实状态，不重复启动。'
    : kept && !resumeHint ? `\n两窗都保留。处理好 ${newPane} 以后原样重跑同一条交接命令，会接着用它补投，不另开。` : '';
  die(1, `${e.message}\n新面板：${cleaned ? newPane + '（空白，已清理）' : newPane || '没建出来'}。先查两端状态，不重发，不使用不明 ID 关窗。${resumeHint}${keptHint}`);
}
